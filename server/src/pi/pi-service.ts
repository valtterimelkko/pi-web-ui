import {
  createAgentSession,
  SessionManager,
  ModelRuntime,
  DefaultResourceLoader,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type CreateAgentSessionOptions,
} from '@earendil-works/pi-coding-agent';
import type { Api, Model } from '@earendil-works/pi-ai';
import { config } from '../config.js';
import type { SessionInfo } from '@pi-web-ui/shared';
import { createWebUIContext, createCommandContextActions, type WebUIContext } from './extension-ui-adapter.js';
import { piSessionIdFromFilename } from './session-identity.js';
import type { SessionPool } from './session-pool.js';
import {
  fetchOpenRouterCatalogue,
  transformOpenRouterCatalogue,
  readOpenRouterCache,
  writeOpenRouterCache,
  openRouterModelIds,
  buildModelSnapshot,
  diffModelSnapshots,
  readSnapshot,
  writeSnapshot,
  OPENROUTER_PROVIDER,
  type OpenRouterProviderConfig,
  type SnapshotDiff,
} from './pi-openrouter-refresh.js';
import { createLogger } from '../logging/logger.js';
import { archiveSessionPathBeforeDelete } from '../session-archive.js';
import { emitSessionShutdown, SESSION_SHUTDOWN_TIMEOUT_MS } from './session-shutdown.js';
import {
  placementForSpawn,
  createPlacementBashToolDefinition,
  isActiveBashOurs,
  appendDegradeLine,
  type PlacementConfig,
} from '../placement/index.js';
import { readSessionIdentity } from './session-cwd.js';
import { observeStreamingChunkReceipt } from '../observability/streaming-telemetry.js';
import { getLoopStallAttributor } from '../observability/loop-stall-attribution.js';
import { ToolArgsBudgetGuard } from './tool-args-budget.js';
import { RunBudgetGuard } from './run-budget.js';
import { createExtensionFactoryResourceLoader, refreshExtensionFactories, runExtensionLoadCriticalSection, type LoaderFactorySnapshot } from './extension-factory-cache.js';

const logger = createLogger('PiService');


/**
 * Force-write a freshly-created SessionManager's in-memory entries to disk and
 * mark the file as flushed so the SDK does not later try to re-create it.
 *
 * Background: the SDK's `SessionManager._persist()` uses `openSync(path, "wx")`
 * (exclusive create) on the first assistant-message write when its internal
 * `flushed` flag is false. Pi Web UI calls `_rewriteFile()` at session creation
 * to make the file exist immediately for other components (registry, replay,
 * debug tooling). `_rewriteFile()` writes the file but does NOT set
 * `flushed = true`, so the SDK's later `_persist()` sees `flushed === false`,
 * assumes the file does not exist yet, calls `openSync(path, "wx")`, and throws
 * `EEXIST` — which masks any real error from the agent run (the EEXIST is
 * thrown from inside `handleRunFailure`, swallowing the original cause).
 *
 * Setting `flushed = true` after `_rewriteFile()` matches the SDK's own
 * internal contract (see `setSessionFile()` / `branch()` in session-manager.js,
 * which set `flushed = true` whenever they call `_rewriteFile()` on a file that
 * already contains entries).
 *
 * This is defensive against an upstream SDK quirk; if the SDK ever exposes a
 * public `flush()` method or changes the `_persist()` write flag from `wx` to
 * `w`/`a`, this helper can be simplified or removed.
 */
function forceFlushSessionManager(sessionManager: SessionManager): void {
  // Cast through unknown to avoid TS collapsing the intersection: the SDK's
  // `flushed` is private, so `SessionManager & { flushed?: boolean }` reduces
  // to `never`. Going through `unknown` sidesteps the private-field clash.
  const sm = sessionManager as unknown as {
    _rewriteFile?: () => void;
    flushed?: boolean;
  };
  if (typeof sm._rewriteFile === 'function') {
    sm._rewriteFile();
  }
  if ('flushed' in sm) {
    sm.flushed = true;
  }
}

export type PiSessionIdentityErrorCode = 'SESSION_FILE_MISSING' | 'SESSION_IDENTITY_MISMATCH';

export class PiSessionIdentityError extends Error {
  constructor(public readonly code: PiSessionIdentityErrorCode, message: string) {
    super(message);
    this.name = 'PiSessionIdentityError';
  }
}

function sessionIdFromFilename(sessionPath: string): string | undefined {
  return piSessionIdFromFilename(sessionPath);
}

/**
 * Fail closed before any SDK session is opened or browser state is switched.
 * Keeping this preflight outside SessionManager prevents a missing or corrupt
 * path from being silently replaced with a newly-created session.
 */
export async function assertPiSessionFileIdentity(
  sessionPath: string,
  options: { knownToExist?: boolean } = {},
): Promise<string> {
  if (!options.knownToExist) {
    const fs = await import('fs/promises');
    try {
      await fs.access(sessionPath);
    } catch {
      throw new PiSessionIdentityError(
        'SESSION_FILE_MISSING',
        `Pi session file no longer exists: ${sessionPath}`,
      );
    }
  }

  const expectedId = sessionIdFromFilename(sessionPath);
  const headerId = await readSessionIdentity(sessionPath);
  if (!expectedId || !headerId || headerId !== expectedId) {
    throw new PiSessionIdentityError(
      'SESSION_IDENTITY_MISMATCH',
      `Pi session header identity does not match its canonical filename: ${sessionPath}`,
    );
  }
  return expectedId;
}

export interface CreateSessionOptions {
  clientId: string;
  cwd?: string;
  sessionPath?: string;
  /** Explicitly authorize first creation at a caller-supplied path. */
  allowCreate?: boolean;
  continueRecent?: boolean;
  inMemory?: boolean;
  webUIContext?: WebUIContext;
}

interface SessionModelLockState {
  readers: number;
  writer: boolean;
  waitingReaders: Array<(release: () => void) => void>;
  waitingWriters: Array<(release: () => void) => void>;
}

/** Owning maps that participate in per-session reference release. */
export interface SessionRefMaps {
  sessions: Map<string, unknown>;
  clientSessionMap: Map<string, string>;
  eventHandlers: Map<string, unknown>;
  clientWebUIContexts: Map<string, unknown>;
}

/**
 * Pure release used by PiService.releaseSessionRefs (WS-path memory
 * robustness, 2026-09-05): drop every owned reference for one exact
 * handler/session identity. A different owner still mapping the same session
 * id keeps the sessions entry alive (identity-safe, sibling-preserving).
 */
export function releaseSessionRefsFrom(maps: SessionRefMaps, handlerKey: string, sessionId: string): boolean {
  maps.eventHandlers.delete(handlerKey);
  maps.clientWebUIContexts.delete(handlerKey);
  if (maps.clientSessionMap.get(handlerKey) === sessionId) {
    maps.clientSessionMap.delete(handlerKey);
  }
  let stillOwned = false;
  for (const owner of maps.clientSessionMap.values()) {
    if (owner === sessionId) { stillOwned = true; break; }
  }
  if (!stillOwned) {
    maps.sessions.delete(sessionId);
    return true;
  }
  return false;
}

/**
 * Correction-08 finding 1: the REAL bash-tool injection builder used by
 * `createSession` — exported so the real call path is testable. Returns undefined
 * when placement was not applied at start-up (byte-identical fallback).
 */
export function buildPlacementBashTools(
  placementCfg: PlacementConfig,
  sessionId: string,
  cwd: string,
  settings?: SettingsManager,
): CreateAgentSessionOptions['customTools'] {
  // The concrete bash definition is behaviour-compatible with the generic
  // ToolDefinition element type; the variance gap is TS-only (runtime test
  // placement-bash-tool.test.ts proves the override on the real SDK).
  return [
    createPlacementBashToolDefinition({ cfg: placementCfg, sessionId, cwd, settings }),
  ] as CreateAgentSessionOptions['customTools'];
}

export class PiService {
  private modelRuntime: ModelRuntime | null = null;
  private initialization: Promise<void> | null = null;
  private resourceLoader: DefaultResourceLoader;
  private sessions: Map<string, AgentSession> = new Map();
  private clientSessionMap: Map<string, string> = new Map(); // clientId -> sessionId
  private eventHandlers: Map<string, (event: AgentSessionEvent) => void> = new Map();
  private sessionPool: SessionPool | null = null;
  private clientWebUIContexts: Map<string, WebUIContext> = new Map(); // clientId -> WebUIContext
  private sessionModelLocks = new Map<string, SessionModelLockState>();

  private modelLockState(sessionId: string): SessionModelLockState {
    let state = this.sessionModelLocks.get(sessionId);
    if (!state) {
      state = { readers: 0, writer: false, waitingReaders: [], waitingWriters: [] };
      this.sessionModelLocks.set(sessionId, state);
    }
    return state;
  }

  private drainModelLock(sessionId: string, state: SessionModelLockState): void {
    if (state.writer) return;
    if (state.readers === 0 && state.waitingWriters.length > 0) {
      state.writer = true;
      const grant = state.waitingWriters.shift() as (release: () => void) => void;
      grant(this.modelLockRelease(sessionId, state, 'write'));
      return;
    }
    if (state.waitingWriters.length === 0 && state.waitingReaders.length > 0) {
      const readers = state.waitingReaders.splice(0);
      state.readers += readers.length;
      for (const grant of readers) grant(this.modelLockRelease(sessionId, state, 'read'));
      return;
    }
    if (state.readers === 0 && state.waitingReaders.length === 0 && state.waitingWriters.length === 0) {
      this.sessionModelLocks.delete(sessionId);
    }
  }

  private modelLockRelease(
    sessionId: string,
    state: SessionModelLockState,
    kind: 'read' | 'write',
  ): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (kind === 'read') state.readers -= 1;
      else state.writer = false;
      this.drainModelLock(sessionId, state);
    };
  }

  /** Acquire a shared lease that keeps this session's selected model stable. */
  async acquireSessionModelLock(sessionId: string): Promise<() => void> {
    const state = this.modelLockState(sessionId);
    if (!state.writer && state.waitingWriters.length === 0) {
      state.readers += 1;
      return this.modelLockRelease(sessionId, state, 'read');
    }
    return new Promise<() => void>((resolve) => state.waitingReaders.push(resolve));
  }

  private async acquireSessionModelChangeLock(sessionId: string): Promise<() => void> {
    const state = this.modelLockState(sessionId);
    if (!state.writer && state.readers === 0) {
      state.writer = true;
      return this.modelLockRelease(sessionId, state, 'write');
    }
    return new Promise<() => void>((resolve) => state.waitingWriters.push(resolve));
  }

  /**
   * Run an operation under a shared model-stability lease. Model changes use an
   * exclusive lease, while overlapping prompt/follow-up leases may coexist.
   */
  async withSessionModelLock<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const release = await this.acquireSessionModelLock(sessionId);
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async withSessionModelChangeLock<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const release = await this.acquireSessionModelChangeLock(sessionId);
    try {
      return await operation();
    } finally {
      release();
    }
  }

  setSessionPool(sessionPool: SessionPool): void {
    this.sessionPool = sessionPool;
  }

  constructor() {
    this.resourceLoader = new DefaultResourceLoader({
      cwd: process.cwd(),
      agentDir: config.piAgentDir || `${process.cwd()}/.pi/agent`,
    });
  }

  async initialize(): Promise<void> {
    if (!this.initialization) {
      // Coalesce concurrent first loads into one initializeOnce(). On failure,
      // clear the cached promise so a later call can retry — a transient
      // first-load failure (e.g. a malformed models.json read) must not
      // permanently poison the service with a cached rejection.
      this.initialization = this.initializeOnce().catch((err) => {
        this.initialization = null;
        throw err;
      });
    }
    await this.initialization;
  }

  private async initializeOnce(): Promise<void> {
    const agentDir = config.piAgentDir || `${process.cwd()}/.pi/agent`;
    const modelRuntime = await ModelRuntime.create({
      authPath: `${agentDir}/auth.json`,
      modelsPath: `${agentDir}/models.json`,
    });
    this.modelRuntime = modelRuntime;

    // Keep the explicit service-environment override. ModelRuntime owns
    // credential resolution and deliberately keeps runtime keys in memory.
    const deepseekApiKey = process.env.DEEPSEEK_API_KEY;
    if (deepseekApiKey) {
      await modelRuntime.setRuntimeApiKey('deepseek', deepseekApiKey);
    }

    // Provider extensions are loaded asynchronously by DefaultResourceLoader.
    // Register their queued providers before taking the model snapshot used by
    // the REST/Internal API model projections. The SDK's higher-level
    // createAgentSessionServices() performs this same flush; PiService creates
    // the shared ModelRuntime itself, so it must do the flush explicitly.
    // B1.2b: the boot-time loader stays the plain constructor loader — boot is
    // a one-off full import either way, and the factory cache pays off on the
    // repeated per-session opens (createSessionResourceLoader).
    await runExtensionLoadCriticalSection(async () => {
      await this.resourceLoader.reload();
    });
    const extensionsResult = this.resourceLoader.getExtensions();
    for (const { name, config: providerConfig, extensionPath } of extensionsResult.runtime?.pendingProviderRegistrations ?? []) {
      try {
        modelRuntime.registerProvider(name, providerConfig);
      } catch (error) {
        logger.errorObject(`[PiService] Extension provider registration failed (${extensionPath})`, error);
      }
    }
    if (extensionsResult.runtime) {
      extensionsResult.runtime.pendingProviderRegistrations = [];
    }
    for (const { provider, extensionPath } of extensionsResult.runtime?.pendingNativeProviderRegistrations ?? []) {
      try {
        modelRuntime.registerNativeProvider(provider);
      } catch (error) {
        logger.errorObject(`[PiService] Native extension provider registration failed (${extensionPath})`, error);
      }
    }
    if (extensionsResult.runtime) {
      extensionsResult.runtime.pendingNativeProviderRegistrations = [];
    }
    // Restore dynamic provider caches after extension registration without
    // allowing a boot-time network refresh. This is a no-op for static
    // providers such as commandcode-provider, but keeps this boundary aligned
    // with the Pi SDK service factory.
    await modelRuntime.refresh?.({ allowNetwork: false });
    this.logExtensions(extensionsResult);

    const modelError = modelRuntime.getError();
    if (modelError) {
      logger.error('[PiService] ModelRuntime error:', modelError);
    }

    const allModels = modelRuntime.getModels();
    const availableModels = await modelRuntime.getAvailable();
    const allProviders = [...new Set(allModels.map(m => m.provider))];
    const availableProviders = [...new Set(availableModels.map(m => m.provider))];
    logger.info('[PiService] All providers loaded:', allProviders.join(', '));
    logger.info('[PiService] Available providers (with auth):', availableProviders.join(', '));

    // Surface the cached OpenRouter catalogue (if any) so models survive a
    // server restart without a network fetch. See refreshOpenRouterModels().
    await this.loadOpenRouterCache();
  }

  private getModelRuntime(): ModelRuntime {
    if (!this.modelRuntime) {
      throw new Error('PiService has not been initialized');
    }
    return this.modelRuntime;
  }

  private logExtensions(extensions: ReturnType<DefaultResourceLoader['getExtensions']>): void {
    if (extensions.extensions.length > 0) {
      logger.info('Loaded extensions:');
      extensions.extensions.forEach(ext => {
        logger.info(`  - ${ext.path}`);
        if (ext.commands.size > 0) {
          logger.info(`    Commands: ${Array.from(ext.commands.keys()).join(', ')}`);
        }
        if (ext.tools.size > 0) {
          logger.info(`    Tools: ${Array.from(ext.tools.keys()).join(', ')}`);
        }
      });
    }
    if (extensions.errors.length > 0) {
      logger.error('Extension loading errors:');
      extensions.errors.forEach(err => logger.error(`  - ${err.path}: ${err.error}`));
    }
  }

  /** Per-session factory snapshots (correction 02); released with the session. */
  private sessionFactorySnapshots = new Map<string, LoaderFactorySnapshot>();

  private async createSessionResourceLoader(cwd: string): Promise<{ loader: DefaultResourceLoader; snapshot?: LoaderFactorySnapshot }> {
    const agentDir = config.piAgentDir || `${process.cwd()}/.pi/agent`;
    // B1.2b: the loader receives the process-cached global extension factories
    // through the SDK's public `extensionFactories` option; every uncached
    // extension (subagent, symlinked, over-budget) plus project-local,
    // configured and package extensions load through the loader's own path at
    // the real cwd. Build and reload run inside ONE critical section: the
    // SDK's extension module cache is a single process-global cwd slot shared
    // by the uncached extensions. Fail-open: any failure in the factory
    // pipeline degrades this session to the plain uncached loader.
    return runExtensionLoadCriticalSection(async () =>
      createExtensionFactoryResourceLoader(cwd, agentDir, {}, (loader) => this.logExtensions(loader.getExtensions())),
    );
  }

  async createSession(options: CreateSessionOptions): Promise<AgentSession> {
    const attributor = getLoopStallAttributor();
    await attributor.spanAsync('pi.service.initialize', () => this.initialize());
    const modelRuntime = this.getModelRuntime();
    const cwd = options.cwd || process.cwd();

    // Create session manager based on options
    let sessionManager: SessionManager;

    if (options.inMemory) {
      sessionManager = SessionManager.inMemory();
    } else if (options.sessionPath) {
      const requestedSessionPath = options.sessionPath;
      const fs = await import('fs/promises');
      let fileExists = false;
      try {
        await fs.access(requestedSessionPath);
        fileExists = true;
      } catch {
        fileExists = false;
      }

      if (fileExists) {
        const expectedId = await assertPiSessionFileIdentity(requestedSessionPath, { knownToExist: true });
        sessionManager = attributor.span('pi.session.open_file', () => SessionManager.open(requestedSessionPath, config.sessionDir));
        if (sessionManager.getSessionId() !== expectedId) {
          throw new PiSessionIdentityError(
            'SESSION_IDENTITY_MISMATCH',
            `Opened Pi session identity does not match its canonical filename: ${options.sessionPath}`,
          );
        }
      } else {
        const expectedId = sessionIdFromFilename(options.sessionPath);
        if (!options.allowCreate) {
          throw new PiSessionIdentityError(
            'SESSION_FILE_MISSING',
            `Pi session file no longer exists: ${options.sessionPath}`,
          );
        }
        logger.info(`[PiService.createSession] Explicitly creating session file with cwd: ${cwd}`);
        sessionManager = attributor.span('pi.session.create_file', () => SessionManager.create(cwd, config.sessionDir));
        const createdId = sessionManager.getSessionId();
        if (!expectedId || createdId !== expectedId) {
          throw new PiSessionIdentityError(
            'SESSION_IDENTITY_MISMATCH',
            `New Pi session identity does not match requested filename: ${options.sessionPath}`,
          );
        }
        sessionManager.setSessionFile(options.sessionPath);
        forceFlushSessionManager(sessionManager);
      }
    } else if (options.continueRecent) {
      sessionManager = attributor.span('pi.session.continue_recent', () => SessionManager.continueRecent(cwd, config.sessionDir));
    } else {
      sessionManager = attributor.span('pi.session.create_file', () => SessionManager.create(cwd, config.sessionDir));
      // Force immediate write to disk so session file exists before anything else needs it
      // (SDK defers writing until first assistant message by default)
      forceFlushSessionManager(sessionManager);
    }

    const { loader: sessionResourceLoader, snapshot: sessionFactorySnapshot } = await attributor.spanAsync('pi.session.resource_loader', () => this.createSessionResourceLoader(cwd));

    // D0 placement: when applied at start-up, replace the built-in bash tool via
    // the real builder below (correction-08 finding 1: placementForSpawn, never a
    // fresh re-resolve — a slice NAME only resolves at start-up).
    const placementCfg = placementForSpawn();
    let placementCustomTools: CreateAgentSessionOptions['customTools'];
    let placementSettings: SettingsManager | undefined;
    if (placementCfg) {
      placementSettings = SettingsManager.create(cwd, config.piAgentDir);
      placementCustomTools = buildPlacementBashTools(placementCfg, sessionManager.getSessionId(), cwd, placementSettings);
    }

    const { session } = await attributor.spanAsync('pi.session.create_agent_session', () => createAgentSession({
      sessionManager,
      modelRuntime,
      resourceLoader: sessionResourceLoader,
      cwd,
      ...(placementSettings ? { settingsManager: placementSettings } : {}),
      ...(placementCustomTools ? { customTools: placementCustomTools } : {}),
    }));

    // D0 upstream-change alarm (runtime half): if a future SDK stops letting
    // customTools override built-ins, degrade to the built-in loudly rather than
    // silently running commands in the control plane's cgroup.
    if (placementCfg && placementCustomTools && !isActiveBashOurs(session, placementCustomTools[0])) {
      appendDegradeLine(placementCfg, session.sessionId, 'bash-tool-not-ours');
      logger.warn(`[PiService] Placement bash tool is not active for session ${session.sessionId}; commands will run unplaced`);
    }

    // Correction 02: the session owns its factory snapshot; /reload refreshes
    // exactly this snapshot (never another session's), and releaseSessionRefs
    // drops it with the session.
    if (sessionFactorySnapshot) {
      this.sessionFactorySnapshots.set(session.sessionId, sessionFactorySnapshot);
    }

    // SessionManager identity was validated before createAgentSession. Do not
    // perform a post-open dispose-on-mismatch check: dispose may persist SDK
    // state, violating the fail-closed no-write guarantee.

    // Store client-to-session mapping
    this.clientSessionMap.set(options.clientId, session.sessionId);

    // Subscribe to events and forward to handler. Every event ALSO passes
    // through the B3a streaming tool-argument budget guard and the B3b
    // per-run output-token / streamed-byte budget guard (this closure is
    // the single funnel for every in-process Pi session: browser, Internal
    // API, hosted and extension-pool paths). On a cap breach either guard
    // emits one synthetic budget event through the same handler and aborts
    // the turn via the public session.abort(). With both caps disabled each
    // guard costs one property read per event.
    const toolArgsBudget = new ToolArgsBudgetGuard({
      callChars: config.piToolArgsMaxCallChars,
      turnChars: config.piToolArgsMaxTurnChars,
    });
    const runBudget = new RunBudgetGuard({
      outputTokens: config.piRunBudgetMaxOutputTokens,
      streamedBytes: config.piRunBudgetMaxStreamedBytes,
    });
    session.subscribe((event) => {
      // Hb3: streaming-path receipt stamp — must run BEFORE the handler so the
      // span covers the whole delivery (projection, fan-out, observers).
      observeStreamingChunkReceipt(session.sessionId, event);
      const handler = this.eventHandlers.get(options.clientId);
      if (handler) {
        handler(event);
      }
      // The synthetic breach events intentionally ride the same funnel as raw
      // session events (both downstream consumers dispatch structurally).
      toolArgsBudget.observe(session, event, (synthetic) => handler?.(synthetic as AgentSessionEvent));
      runBudget.observe(session, event, (synthetic) => handler?.(synthetic as AgentSessionEvent));
    });

    // Always bind extensions before exposing the session. bindExtensions()
    // emits session_start, which extension lifecycle guards rely on even for
    // browserless/Internal API sessions that have no Web UI context.
    try {
      if (options.webUIContext) {
        // Make the identity available to extension UI callbacks before
        // session_start runs; interactive startup requests must not wait for
        // bindExtensions() itself to return.
        options.webUIContext.sessionId = session.sessionId;
        this.clientWebUIContexts.set(options.clientId, options.webUIContext);

        const uiContext = createWebUIContext(options.webUIContext);
        const commandContext = createCommandContextActions({
          clientId: options.clientId,
          sessionId: session.sessionId,
          piService: {
            removeClient: this.removeClient.bind(this),
            cleanup: this.cleanup.bind(this),
            reloadSession: this.reloadSession.bind(this),
            navigateSessionTree: this.navigateSessionTree.bind(this),
          },
          sessionPool: this.sessionPool || {
            createClientSession: async () => ({ sessionId: '', session: {} }),
            switchClientSession: async () => ({ sessionId: '', session: {} }),
            removeClient: () => {},
          },
          waitForIdle: () => session.waitForIdle(),
        });

        await session.bindExtensions({
          uiContext,
          commandContextActions: commandContext,
          onError: (error) => {
            options.webUIContext?.sendToClient({
              type: 'extension_error',
              extensionPath: error.extensionPath,
              event: error.event,
              error: error.error,
            });
          },
        });
      } else {
        await session.bindExtensions({});
      }
    } catch (error) {
      // Do not erase a newer concurrent creation for the same client ID.
      if (this.clientSessionMap.get(options.clientId) === session.sessionId) {
        this.clientSessionMap.delete(options.clientId);
        this.clientWebUIContexts.delete(options.clientId);
        this.removeEventHandler(options.clientId);
      }
      // Correction 03 (minor): the failed session's factory snapshot must not
      // outlive its disposed session.
      this.sessionFactorySnapshots.delete(session.sessionId);
      // B5 (finding F1): the extensions already ran session_start during bind —
      // give them the bounded shutdown emission before the SDK object dies.
      await emitSessionShutdown(session, { reason: 'quit' }, SESSION_SHUTDOWN_TIMEOUT_MS);
      session.dispose();
      throw error;
    }

    this.sessions.set(session.sessionId, session);
    return session;
  }

  getSession(sessionId: string): AgentSession | undefined {
    return this.sessions.get(sessionId);
  }

  async reloadSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    // Round-2 review finding 1 (B1.2): a session reload runs inside the same
    // critical section as session opens, because the SDK's extension module
    // cache is one process-global cwd slot shared by the uncached extensions.
    // Correction 02 (major): refresh EXACTLY this session's factory snapshot —
    // atomically, only with successful imports; never another session's. A
    // removed extension or an over-budget scan leaves the snapshot (and the
    // open session) intact; a failed re-import surfaces as that extension's
    // load error, matching the uncached path. Newly added or removed extension
    // FILES reach an already-open session only at its next open (documented in
    // docs/ARCHITECTURE.md); code changes reload here.
    // This is the path behind the normal `ctx.reload()` adapter
    // (extension-ui-adapter.ts → piService.reloadSession).
    await runExtensionLoadCriticalSection(async () => {
      const snapshot = this.sessionFactorySnapshots.get(sessionId);
      if (snapshot) {
        await refreshExtensionFactories(config.piAgentDir || `${process.cwd()}/.pi/agent`, { snapshot });
      }
      await session.reload();
    });
  }

  async navigateSessionTree(
    sessionId: string,
    targetId: string,
    options?: Parameters<AgentSession['navigateTree']>[1]
  ): Promise<Awaited<ReturnType<AgentSession['navigateTree']>>> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    return session.navigateTree(targetId, options);
  }

  getSessionByClientId(clientId: string): AgentSession | undefined {
    const sessionId = this.clientSessionMap.get(clientId);
    if (!sessionId) return undefined;
    return this.sessions.get(sessionId);
  }

  getSessionIdByClientId(clientId: string): string | undefined {
    return this.clientSessionMap.get(clientId);
  }

  setEventHandler(clientId: string, handler: (event: AgentSessionEvent) => void): void {
    this.eventHandlers.set(clientId, handler);
  }

  removeEventHandler(clientId: string): void {
    this.eventHandlers.delete(clientId);
  }

  /**
   * Canonical per-session reference release (WS-path memory robustness,
   * 2026-09-05). MultiSessionManager unload/dispose previously removed only
   * the event handler and its own map entry, leaving strong references here —
   * probe: 30 unloads left 30 sessions + 30 client mappings + 30 UI contexts
   * retained, so maxSessions-style bounds understated true residency. Removes
   * every owned reference for the exact handler/session identity; idempotent;
   * never touches a sibling session or an unrelated owner of the same id.
   */
  releaseSessionRefs(handlerKey: string, sessionId: string): void {
    // Correction 03 (major): the snapshot lives exactly as long as the session
    // entry — a sibling owner still mapping the session keeps it, so the
    // sibling's /reload keeps refreshing factories.
    const sessionEntryReleased = releaseSessionRefsFrom(
      {
        sessions: this.sessions,
        clientSessionMap: this.clientSessionMap,
        eventHandlers: this.eventHandlers,
        clientWebUIContexts: this.clientWebUIContexts,
      },
      handlerKey,
      sessionId,
    );
    if (sessionEntryReleased && sessionId) this.sessionFactorySnapshots.delete(sessionId);
  }

  async listSessions(cwd?: string): Promise<SessionInfo[]> {
    const sessions = await SessionManager.list(cwd || process.cwd(), config.sessionDir);
    return sessions.map(s => ({
      id: s.id,
      path: s.path,
      firstMessage: s.firstMessage,
      messageCount: s.messageCount,
      cwd: s.cwd,
      name: s.name,
      sdkType: 'pi' as const,
      parentSessionPath: s.parentSessionPath,
      createdAt: s.created,
      lastActivity: s.modified,
    }));
  }

  async listAllSessions(): Promise<SessionInfo[]> {
    const sessions = await SessionManager.listAll();
    return sessions.map(s => ({
      id: s.id,
      path: s.path,
      firstMessage: s.firstMessage,
      messageCount: s.messageCount,
      cwd: s.cwd,
      name: s.name,
      sdkType: 'pi' as const,
      parentSessionPath: s.parentSessionPath,
      createdAt: s.created,
      lastActivity: s.modified,
    }));
  }

  async deleteSession(sessionPath: string): Promise<void> {
    const fs = await import('fs/promises');
    await archiveSessionPathBeforeDelete(sessionPath);
    await fs.unlink(sessionPath);
  }

  async getAvailableModels(): Promise<readonly Model<Api>[]> {
    await this.initialize();
    const models = await this.getModelRuntime().getAvailable();

    // Log available providers for debugging
    const providers = [...new Set(models.map(m => m.provider))];
    logger.info('[PiService] Available model providers:', providers.join(', '));
    logger.info(`[PiService] Total models available: ${models.length}`);

    return models;
  }

  /**
   * Register an OpenRouter provider config into the live ModelRuntime so its
   * models appear in the picker and route via the Pi SDK's built-in OpenRouter
   * support (env-detected key + attribution headers). No literal secret is
   * stored: the config uses an env-reference resolved lazily by the SDK.
   */
  registerOpenRouterProvider(providerConfig: OpenRouterProviderConfig): void {
    this.getModelRuntime().registerProvider(OPENROUTER_PROVIDER, {
      name: 'OpenRouter',
      baseUrl: providerConfig.baseUrl,
      api: providerConfig.api,
      apiKey: providerConfig.apiKey,
      models: providerConfig.models,
    });
    logger.info(
      `[PiService] Registered OpenRouter provider: ${providerConfig.models.length} models`,
    );
  }

  /**
   * Load the cached OpenRouter catalogue (if any) and register it so the full
   * gateway model list survives a server restart without a network fetch.
   * Idempotent; a no-op when disabled, unauthenticated, or no cache exists.
   */
  async loadOpenRouterCache(): Promise<void> {
    if (!config.piOpenrouterModelsEnabled) return;
    const cached = await readOpenRouterCache(config.piOpenrouterModelsCachePath);
    if (!cached || cached.models.length === 0) return;
    if (!this.getModelRuntime().hasConfiguredAuth(OPENROUTER_PROVIDER)) {
      logger.info(
        '[PiService] OpenRouter catalogue cached but provider not authenticated (no key in auth.json or OPENROUTER_API_KEY); skipping registration',
      );
      return;
    }
    this.registerOpenRouterProvider(cached);
  }

  /**
   * Refresh the OpenRouter model catalogue: fetch the public /api/v1/models
   * endpoint, cache it, register it into the running registry, and report a
   * snapshot diff. This is the Pi-SDK analogue of OpenCodeService.refreshModels()
   * and drives the weekly automation. No secrets are read or written.
   *
   * Fails closed (throws) on fetch failure so the cache/snapshot are never
   * clobbered with an empty or garbled result.
   */
  async refreshOpenRouterModels(): Promise<{
    available: boolean;
    cacheWarmed: boolean;
    registered: boolean;
    recycled: boolean;
    recycleDeferred: boolean;
    runningSessions: number;
    providerCount: number;
    modelCount: number;
    diff: SnapshotDiff;
    snapshotPath: string;
    generatedAt: string;
  }> {
    if (!config.piOpenrouterModelsEnabled) {
      throw new Error(
        'OpenRouter model surfacing is disabled (PI_OPENROUTER_MODELS_ENABLED=false)',
      );
    }
    const snapshotPath = config.piOpenrouterModelsSnapshotPath;

    const resp = await fetchOpenRouterCatalogue();
    const providerConfig = transformOpenRouterCatalogue(resp);

    await writeOpenRouterCache(config.piOpenrouterModelsCachePath, providerConfig).catch((err) => {
      logger.error('[PiService] Failed to persist OpenRouter model cache:', err);
    });

    // Registration only matters when the provider is authenticated (key in
    // auth.json or OPENROUTER_API_KEY); otherwise the models are cached and
    // ready, and will appear once auth is configured.
    await this.initialize();
    const registered = this.getModelRuntime().hasConfiguredAuth(OPENROUTER_PROVIDER);
    if (registered) {
      this.registerOpenRouterProvider(providerConfig);
    } else {
      logger.info(
        '[PiService] OpenRouter catalogue cached but provider not authenticated (no key in auth.json or OPENROUTER_API_KEY); not registering',
      );
    }

    const snapshot = buildModelSnapshot(openRouterModelIds(providerConfig));
    const prev = await readSnapshot(snapshotPath);
    const diff = diffModelSnapshots(prev, snapshot);
    await writeSnapshot(snapshotPath, snapshot).catch((err) => {
      logger.error('[PiService] Failed to persist OpenRouter model snapshot:', err);
    });

    logger.info(
      `[PiService] OpenRouter refresh: ${providerConfig.models.length} models${
        diff.changed ? `, ${diff.addedModels.length} added / ${diff.removedModels.length} removed` : ', no change'
      }`,
    );

    return {
      available: true,
      cacheWarmed: true,
      registered,
      recycled: false,
      recycleDeferred: false,
      runningSessions: this.sessions.size,
      providerCount: 1,
      modelCount: providerConfig.models.length,
      diff,
      snapshotPath,
      generatedAt: snapshot.generatedAt,
    };
  }

  /**
   * Get loaded skills from the resource loader.
   * Returns skill names and descriptions for slash command auto-complete.
   */
  getSkills() {
    const { skills, diagnostics } = this.resourceLoader.getSkills();
    
    // Log any skill loading diagnostics
    if (diagnostics.length > 0) {
      diagnostics.forEach(d => {
        logger.info(`[PiService] Skill diagnostic: ${d.type} - ${d.message} (${d.path})`);
      });
    }
    
    return skills.map(skill => ({
      name: skill.name,
      description: skill.description,
      path: skill.filePath,
      disableModelInvocation: skill.disableModelInvocation,
    }));
  }

  /**
   * Get loaded extension commands from the resource loader.
   * Returns command names and descriptions for slash command auto-complete.
   */
  getExtensionCommands() {
    const extensionsResult = this.resourceLoader.getExtensions();
    const commands: Array<{ name: string; description: string; extension: string }> = [];
    
    for (const ext of extensionsResult.extensions) {
      for (const [cmdName, cmd] of ext.commands) {
        commands.push({
          name: cmdName,
          description: cmd.description || '',
          extension: ext.path,
        });
      }
    }
    
    return commands;
  }

  async setModel(sessionId: string, modelId: string): Promise<void> {
    await this.initialize();
    return this.withSessionModelChangeLock(sessionId, async () => {
      logger.info(`[PiService.setModel] Setting model for session ${sessionId} to ${modelId}`);

      const session = this.sessions.get(sessionId);
      if (!session) {
        logger.error(`[PiService.setModel] Session not found: ${sessionId}`);
        throw new Error(`Session not found: ${sessionId}`);
      }

      logger.info(`[PiService.setModel] Found session: ${session.sessionId}, file: ${session.sessionFile || 'N/A'}`);
      logger.info(`[PiService.setModel] Current model before change: ${session.model ? `${session.model.provider}/${session.model.id}` : 'none'}`);

      // Parse modelId format "provider/model-name"
      const [provider, ...modelParts] = modelId.split('/');
      const modelName = modelParts.join('/');

      if (!provider || !modelName) {
        logger.error(`[PiService.setModel] Invalid model ID format: ${modelId}`);
        throw new Error(`Invalid model ID format: ${modelId}. Expected "provider/model-name"`);
      }

      logger.info(`[PiService.setModel] Looking up model: provider=${provider}, name=${modelName}`);

      const model = this.getModelRuntime().getModel(provider, modelName);
      if (!model) {
        logger.error(`[PiService.setModel] Model not found in runtime: ${modelId}`);
        logger.info(`[PiService.setModel] Available models will be logged on next getAvailableModels call`);
        throw new Error(`Model not found: ${modelId}`);
      }

      logger.info(`[PiService.setModel] Found model in registry: ${JSON.stringify(model)}`);

      try {
        await session.setModel(model);
        logger.info(`[PiService.setModel] session.setModel() completed successfully`);

        // Verification: read back the model to confirm it was set
        const verifiedModel = session.model;
        if (!verifiedModel) {
          logger.error(`[PiService.setModel] Verification failed: session.model is null after setModel`);
          throw new Error('Model change verification failed: session.model is null after setModel');
        }

        const expectedModelId = model.id || modelName;
        if (verifiedModel.id !== expectedModelId || verifiedModel.provider !== provider) {
          logger.error(`[PiService.setModel] Verification failed: expected ${provider}/${expectedModelId}, got ${verifiedModel.provider}/${verifiedModel.id}`);
          throw new Error(`Model change verification failed: expected ${provider}/${expectedModelId}, got ${verifiedModel.provider}/${verifiedModel.id}`);
        }

        logger.info(`[PiService.setModel] Verification passed: model is now ${verifiedModel.provider}/${verifiedModel.id}`);
      } catch (error) {
        logger.error(`[PiService.setModel] Error during session.setModel() or verification:`, error);
        throw error;
      }
    });
  }

  async removeClient(clientId: string): Promise<void> {
    const sessionId = this.clientSessionMap.get(clientId);
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    // Dispose only when this client was the last owner of the session id. A
    // sibling client still mapping the same id keeps a live session; disposing
    // here would kill it and leave a dead object in `sessions` (reviewer
    // finding 1).
    let siblingStillOwns = false;
    if (sessionId) {
      for (const [key, mapped] of this.clientSessionMap.entries()) {
        if (key !== clientId && mapped === sessionId) {
          siblingStillOwns = true;
          break;
        }
      }
    }
    if (session && !siblingStillOwns) {
      // B5 (finding F1): bounded shutdown emission before the SDK object dies.
      await emitSessionShutdown(session, { reason: 'quit' }, SESSION_SHUTDOWN_TIMEOUT_MS);
      session.dispose();
    }
    // Canonical release (B1 heap retainer 1): drops eventHandlers /
    // clientSessionMap / clientWebUIContexts for this client, and the sessions
    // entry once no other owner still maps that session id (identity-safe).
    this.releaseSessionRefs(clientId, sessionId ?? '');
  }

  /**
   * Set the Web UI context for a client (used for extension binding)
   */
  setClientWebUIContext(clientId: string, webUIContext: WebUIContext): void {
    this.clientWebUIContexts.set(clientId, webUIContext);
  }

  /**
   * Get the Web UI context for a client
   */
  getClientWebUIContext(clientId: string): WebUIContext | undefined {
    return this.clientWebUIContexts.get(clientId);
  }

  async cleanup(): Promise<void> {
    // Drain the session pool first so pooled sessions are disposed and their
    // PiService-owned references released (this also clears clientWebUIContexts
    // via removeClient). Reviewer finding 4: previously the pool kept its
    // clientSessions map after cleanup, strongly retaining disposed sessions.
    if (this.sessionPool) {
      for (const clientId of this.sessionPool.getActiveClients()) {
        // B5 correction 01: awaited — the pool teardown emits the bounded
        // session_shutdown before disposing, so it settles before the
        // remaining-sessions pass below (identity-safe release keeps the
        // drained sessions out of that pass: no double emission).
        await this.sessionPool.removeClient(clientId);
      }
    }
    // B5 (finding F1): the remaining (non-pool) sessions get their bounded
    // shutdown emission before disposal — in parallel so the whole cleanup
    // stays within one emission bound.
    const remaining = [...this.sessions.values()];
    await Promise.all(
      remaining.map((session) =>
        emitSessionShutdown(session, { reason: 'quit' }, SESSION_SHUTDOWN_TIMEOUT_MS).catch(() => undefined),
      ),
    );
    for (const session of remaining) {
      session.dispose();
    }
    this.sessions.clear();
    this.clientSessionMap.clear();
    this.eventHandlers.clear();
    this.clientWebUIContexts.clear();
    // Correction 03 (minor): direct/non-pool sessions' factory snapshots die
    // with cleanup too — nothing may retain per-loader factory closures.
    this.sessionFactorySnapshots.clear();
  }
}

// Singleton instance
let piService: PiService | null = null;

export function getPiService(): PiService {
  if (!piService) {
    piService = new PiService();
  }
  return piService;
}

export async function initializePiService(): Promise<PiService> {
  const service = getPiService();
  await service.initialize();
  return service;
}
