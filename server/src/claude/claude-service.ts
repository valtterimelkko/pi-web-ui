/**
 * Claude Service
 * Orchestrates Claude CLI subprocess management, session persistence, and
 * event routing for the Dual-SDK feature.
 */

import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { MAX_HUMAN_PINNED_SESSIONS_PER_RUNTIME } from '@pi-web-ui/shared';
import type { NormalizedEvent } from '@pi-web-ui/shared';
import { ClaudeProcessPool, resolveClaudeSessionPath } from './claude-process-pool.js';
import { ClaudeSessionStore } from './claude-session-store.js';
import { SessionRegistryManager, getSessionRegistry } from '../session-registry.js';
import { sessionIdentityFromEntry } from '../session-env-identity.js';
import { config } from '../config.js';
import { ClaudeChannelService } from './claude-channel-service.js';
import { ClaudeSdkService, type AskUserQuestionResolution, type AskUserQuestionCloseReason } from './claude-sdk-service.js';
import {
  ClaudeProfileManager,
  resolveProfile,
  mapThinkingLevelToEffort,
  type ClaudeProfile,
  type ClaudeProfileCapacity,
  type ResolvedClaudeLaunch,
} from './claude-profiles.js';
import {
  CLAUDE_AUTH_EXPIRED_CODE,
  isClaudeAuthError,
  buildReauthMessage,
} from './claude-auth-errors.js';
import { createLogger } from '../logging/logger.js';
import { ClaudeBackendNotAllowedError, type ClaudeExecutionBackend } from './claude-backend-policy.js';
import { CLAUDE_FAMILIES, ClaudeModelNotRecognisedError, parseClaudeModelRequest } from './claude-models.js';

const logger = createLogger('ClaudeService');


// ─── Public interfaces ────────────────────────────────────────────────────────

export interface ClaudeAuthStatus {
  ok: boolean;
  error?: string;
  email?: string;
  subscriptionType?: string;
}

// ─── ClaudeService ────────────────────────────────────────────────────────────

/** An exact id is kept as asked; any other name of a Claude family becomes its alias; the rest is refused. */
function normalizeClaudeModel(model: string): string {
  const lower = model.toLowerCase();
  const normalized = parseClaudeModelRequest(lower)?.model ?? CLAUDE_FAMILIES.find((family) => lower.includes(family));
  if (!normalized) throw new ClaudeModelNotRecognisedError(model);
  return normalized;
}

export class ClaudeService {
  private processPool: ClaudeProcessPool;
  private sessionStore: ClaudeSessionStore;
  private registry: SessionRegistryManager;
  private sessionsWithHistory: Set<string> = new Set();
  private promptReservations: Set<string> = new Set();

  /** API observers — receive every normalized event for a session, regardless of which client prompted. */
  private apiObservers: Map<string, Set<(event: NormalizedEvent) => void>> = new Map();
  /** Independent residency claims per session; `web-ui` is the human pin. */
  private pinClaims = new Map<string, Set<string>>();
  private static readonly MAX_PINNED_SESSIONS = MAX_HUMAN_PINNED_SESSIONS_PER_RUNTIME;
  private channelService: ClaudeChannelService | null = null;
  private sdkService: ClaudeSdkService | null = null;
  private profileManager: ClaudeProfileManager | null = null;
  private stopPromise: Promise<void> | null = null;

  constructor(cfg: {
    claudeSessionDir: string;
    registryPath: string;
    maxProcesses?: number;
    useChannel?: boolean;
    channelPluginDir?: string;
    channelWsPort?: number;
    channelHookPort?: number;
    useSdk?: boolean;
    profilesPath?: string;
    defaultProfileId?: string;
  }) {
    this.processPool = new ClaudeProcessPool(cfg.maxProcesses ?? 10);
    this.sessionStore = new ClaudeSessionStore(cfg.claudeSessionDir);
    this.registry = getSessionRegistry(cfg.registryPath);

    if (cfg.useChannel && cfg.channelPluginDir) {
      this.channelService = new ClaudeChannelService({
        claudeSessionDir: cfg.claudeSessionDir,
        registryPath: cfg.registryPath,
        pluginDir: cfg.channelPluginDir,
        wsPort: cfg.channelWsPort ?? 3100,
        hookPort: cfg.channelHookPort ?? 3101,
        cwd: process.cwd(),
      });
    }

    // SDK backend (opt-in via config.claudeProfilesEnabled + config.claudeSdkEnabled)
    if (cfg.useSdk) {
      this.sdkService = new ClaudeSdkService({
        claudeSessionDir: cfg.claudeSessionDir,
        registryPath: cfg.registryPath,
        profilesPath: cfg.profilesPath ?? '',
        defaultProfileId: cfg.defaultProfileId,
      });
      this.profileManager = this.sdkService.profiles;
    }
  }

  async startChannel(): Promise<void> {
    if (this.channelService) {
      await this.channelService.start();
    }
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.processPool.dispose();
    this.sdkService?.dispose();
    this.stopPromise = (this.channelService?.stop() ?? Promise.resolve()).then(() => undefined);
    return this.stopPromise;
  }

  sendPermissionResponse(sessionId: string, requestId: string, allowed: boolean): void {
    if (this.channelService) {
      this.channelService.sendPermissionResponse(sessionId, requestId, allowed);
    }
  }

  /**
   * True iff an SDK AskUserQuestion dialog with this requestId is pending.
   * Returns false when the SDK backend is not enabled or no such request exists.
   */
  isPendingAskUserQuestion(requestId: string): boolean {
    return this.sdkService?.isPendingAskUserQuestion(requestId) ?? false;
  }

  /** Resolve a pending SDK question identifier to its canonical pair and owner. */
  resolveAskUserQuestionKey(idOrToolCallId: string): { requestId: string; toolCallId: string; sessionId: string } | undefined {
    return this.sdkService?.resolveAskUserQuestionKey(idOrToolCallId);
  }

  listPendingAskUserQuestionsForSession(sessionId: string) {
    return this.sdkService?.listPendingAskUserQuestionsForSession(sessionId) ?? [];
  }

  /**
   * Resolve a pending SDK AskUserQuestion with structured answers / cancellation.
   * Keyed by requestId (a globally-unique UUID), so the WebSocket path — which
   * only carries the requestId — can resolve it without a sessionId.
   * Returns the SDK service's success boolean (false when there is no SDK
   * backend or the requestId is unknown/already resolved).
   */
  respondToAskUserQuestion(requestId: string, response: AskUserQuestionResolution): boolean {
    if (!this.sdkService) return false;
    return this.sdkService.respondToAskUserQuestion(requestId, response);
  }

  /**
   * Cancel every still-pending SDK AskUserQuestion for a session, emitting one
   * `ask_user_question_closed` event per request with the given reason. Used by
   * the connection layer's disconnect grace timer (reason `disconnected`).
   * Harmless no-op when the SDK backend is not enabled or the session has
   * nothing pending.
   */
  cancelPendingAskUserQuestionsForSession(sessionId: string, reason: AskUserQuestionCloseReason): void {
    this.sdkService?.cancelPendingAskUserQuestionsForSession(sessionId, reason);
  }

  /** True iff any SDK AskUserQuestion is currently pending for `sessionId`. */
  hasPendingAskUserQuestionForSession(sessionId: string): boolean {
    return this.sdkService?.hasPendingAskUserQuestionForSession(sessionId) ?? false;
  }

  /** True iff `requestId` was an SDK AskUserQuestion that recently closed. */
  wasRecentlyResolvedAskUserQuestion(requestId: string): boolean {
    return this.sdkService?.wasRecentlyResolvedAskUserQuestion(requestId) ?? false;
  }

  hasChannelSession(sessionId: string): boolean {
    return this.channelService?.hasSession(sessionId) ?? false;
  }

  private hasDirectSession(sessionId: string): boolean {
    return this.pinClaims.has(sessionId)
      || this.processPool.isActive(sessionId)
      || this.sessionsWithHistory.has(sessionId)
      || existsSync(this.sessionStore.getFilePath(sessionId))
      || (this.registry.getSync(sessionId)?.sdkType === 'claude');
  }

  // ── Auth & availability ───────────────────────────────────────────────────

  /**
   * Check whether Claude Code CLI is authenticated and using subscription auth.
   */
  async validateAuth(): Promise<ClaudeAuthStatus> {
    try {
      const result = execSync('claude auth status --json', {
        encoding: 'utf-8',
        timeout: 5000,
      });

      const status = JSON.parse(result) as {
        loggedIn?: boolean;
        email?: string;
        subscriptionType?: string;
        apiProvider?: string;
      };

      if (!status.loggedIn) {
        return {
          ok: false,
          error: 'Claude Code not logged in. Run: claude auth login',
        };
      }

      // Warn (but don't fail) if a pay-per-use API key is present in the
      // environment — Claude Direct sessions will strip it at spawn time.
      if (process.env.ANTHROPIC_API_KEY) {
        logger.warn(
          '[ClaudeService] WARNING: ANTHROPIC_API_KEY detected in env — ' +
            'Claude Direct sessions will strip it to force subscription auth',
        );
      }

      return {
        ok: true,
        email: status.email,
        subscriptionType: status.subscriptionType,
      };
    } catch {
      return {
        ok: false,
        error: 'Claude Code not installed or auth check failed',
      };
    }
  }

  /**
   * Return true if the `claude` CLI binary is accessible on PATH.
   */
  async isAvailable(): Promise<boolean> {
    try {
      execSync('which claude', { timeout: 2000 });
      return true;
    } catch {
      return false;
    }
  }

  // ── Session lifecycle ─────────────────────────────────────────────────────

  /**
   * Create a new Claude session: allocate IDs, register in the registry and
   * session store, and return the IDs.
   *
   * When a profileId is provided (or a default profile exists), the session
   * is created with the profile's backend (sdk-subscription, cli-direct, or channel).
   *
   * `requireBackend` (Internal API) fails closed with
   * ClaudeBackendNotAllowedError unless the resolved profile is SDK-backed, and
   * never lets an unhealthy SDK fall through to direct CLI.
   */
  async createSession(
    cwd: string,
    model: string = 'sonnet',
    thinkingLevel?: string,
    profileId?: string,
    options: { requireBackend?: 'sdk-subscription' } = {},
  ): Promise<{ sessionId: string; claudeSessionId: string }> {
    const explicitProfileRequested = profileId !== undefined;
    if (explicitProfileRequested && !profileId?.trim()) {
      throw new Error('Explicit Claude profile id must be a non-empty value.');
    }

    // Resolve the effective profile.
    //
    // Resolution order:
    //   1. An explicit profileId always wins.
    //   2. A bare Claude alias (sonnet/opus/haiku/fable) or an exact id
    //      (claude-opus-5-5) resolves to the Claude SDK profile for that
    //      family — never the configured default profile, whose own model would
    //      replace the one asked for. An exact id also overrides the profile's alias.
    //      This keeps a bare "Claude Sonnet" selection on the SDK backend even
    //      when the default profile is another backend.
    //   3. Otherwise fall back to the configured default profile.
    let profile: ClaudeProfile | undefined;
    let effectiveProfileId = profileId;
    const requested = explicitProfileRequested ? undefined : parseClaudeModelRequest(model);
    if (options.requireBackend && !explicitProfileRequested && !requested) throw new ClaudeModelNotRecognisedError(model);
    if (!explicitProfileRequested && !effectiveProfileId && this.profileManager) {
      if (requested) {
        effectiveProfileId = this.findNativeClaudeProfileId(requested.family);
      } else {
        effectiveProfileId = this.profileManager.getDefaultProfileId();
      }
    }

    if (effectiveProfileId) {
      if (!this.profileManager) {
        if (explicitProfileRequested) throw new Error(`Explicit Claude profile '${profileId}' cannot be resolved because profiles are disabled.`);
      } else {
        try {
          profile = this.profileManager.requireProfile(effectiveProfileId);
        } catch (err) {
          if (explicitProfileRequested) throw err;
          logger.warn(`[ClaudeService] Profile '${effectiveProfileId}' not available:`, err instanceof Error ? err.message : err);
        }
      }
    }

    if (options.requireBackend === 'sdk-subscription') {
      if (!profile) {
        throw new ClaudeBackendNotAllowedError('direct', `no SDK profile resolves for model '${model}'`);
      }
      if (profile.backend !== 'sdk-subscription') {
        throw new ClaudeBackendNotAllowedError(profile.backend, `profile '${profile.id}'`);
      }
    }

    // Resolve backend health once. Re-checking and then falling through creates
    // a race where an explicitly selected SDK/channel profile can silently run
    // through Direct CLI instead.
    const sdkHealthy = profile?.backend === 'sdk-subscription' && this.sdkService
      ? await this.sdkService.isHealthy()
      : false;
    const channelHealthy = profile?.backend === 'channel' && this.channelService
      ? await this.channelService.isHealthy()
      : false;

    // An explicit profile is an exact backend/provider binding. It must never
    // degrade to another backend when the requested route is unavailable.
    if ((explicitProfileRequested || options.requireBackend) && profile) {
      if (profile.backend === 'sdk-subscription' && !sdkHealthy) {
        throw new Error(`Explicit Claude profile '${profile.id}' requires the SDK subscription backend, which is unavailable or unhealthy.`);
      }
      if (profile.backend === 'channel' && !channelHealthy) {
        throw new Error(`Explicit Claude profile '${profile.id}' requires the channel backend, which is unavailable or unhealthy.`);
      }
    }

    // Route to the appropriate backend.
    if (profile?.backend === 'sdk-subscription' && this.sdkService && sdkHealthy) {
      const result = await this.sdkService.createSession(cwd, model, thinkingLevel, profile.id, requested?.pinned ? requested.model : undefined);
      // Record profile metadata in registry
      await this.registry.upsert({
        id: result.sessionId,
        sdkType: 'claude',
        cwd,
        claudeProfileId: profile.id,
        claudeProfileBackend: 'sdk-subscription',
        claudeProviderId: 'anthropic',
      });
      return { sessionId: result.sessionId, claudeSessionId: result.claudeSessionId };
    }

    if (profile?.backend === 'channel' && this.channelService && channelHealthy) {
      const result = await this.channelService.createSession(cwd, profile.model ?? model, thinkingLevel);
      await this.registry.upsert({
        id: result.sessionId,
        sdkType: 'claude',
        cwd,
        model: profile.model ?? model,
        claudeProfileId: profile.id,
        claudeProfileBackend: 'channel',
        claudeProviderId: 'anthropic',
      });
      return result;
    }

    // Direct CLI (default or cli-direct profile). Explicit non-direct profiles
    // have already returned or thrown above, so this is never their fallback.
    const sessionId = randomUUID();
    const claudeSessionId = randomUUID();
    const effectiveModel = profile?.model ?? model;

    await this.sessionStore.initSession(sessionId, claudeSessionId, cwd, effectiveModel);
    const filePath = this.sessionStore.getFilePath(sessionId);
    await this.registry.upsert({
      id: sessionId,
      sdkType: 'claude',
      path: filePath,
      claudeSessionId,
      cwd,
      model: effectiveModel,
      thinkingLevel,
      firstMessage: '',
      messageCount: 0,
      status: 'idle',
      claudeProfileId: profile?.id,
      claudeProfileBackend: profile ? 'cli-direct' : undefined,
      claudeProviderId: profile ? 'anthropic' : undefined,
    });

    return { sessionId, claudeSessionId };
  }

  // ── Prompt execution ──────────────────────────────────────────────────────

  /**
   * Run a prompt against an existing Claude session.
   * Streams normalised events to `onEvent` and calls `onComplete` when done.
   */
  // ── Mid-run steering (SDK backend only) ──────────────────────────────────

  /**
   * Steer a running SDK-backed turn (message joins the current run at the
   * next tool boundary). Returns false when the session is not steerable:
   * idle session, non-SDK backend, or a channel session.
   */
  steer(sessionId: string, text: string): boolean {
    if (this.hasChannelSession(sessionId)) return false;
    if (!this.sdkService) return false;
    return this.sdkService.steer(sessionId, text);
  }

  /** Queue a follow-up on a running SDK-backed turn (runs after it ends). */
  followUp(sessionId: string, text: string): boolean {
    if (this.hasChannelSession(sessionId)) return false;
    if (!this.sdkService) return false;
    return this.sdkService.followUp(sessionId, text);
  }

  async sendPrompt(
    sessionId: string,
    prompt: string,
    onEvent: (event: NormalizedEvent) => void,
    onComplete: (error?: Error) => void,
  ): Promise<void> {
    if (this.promptReservations.has(sessionId) || this.isRunning(sessionId)) {
      throw new Error(`Claude session is already running: ${sessionId}`);
    }
    this.promptReservations.add(sessionId);
    const releaseAndComplete = (error?: Error) => {
      this.promptReservations.delete(sessionId);
      onComplete(error);
    };
    try {
      await this.sendPromptReserved(sessionId, prompt, onEvent, releaseAndComplete);
    } catch (error) {
      this.promptReservations.delete(sessionId);
      throw error;
    }
  }

  private async sendPromptReserved(
    sessionId: string,
    prompt: string,
    onEvent: (event: NormalizedEvent) => void,
    onComplete: (error?: Error) => void,
  ): Promise<void> {
    // Fan every backend's normalized events out to API observers so subscribers
    // (e.g. the notification layer) see agent_end regardless of which client
    // started the prompt. Mirrors the OpenCode/Pi service-level observers.
    const observedOnEvent = (event: NormalizedEvent): void => {
      try { onEvent(event); } catch { /* non-fatal */ }
      this.emitApiObserverEvent(sessionId, event);
    };

    // Route to channel if this is a channel session
    if (this.hasChannelSession(sessionId)) {
      return this.channelService!.sendPrompt(sessionId, prompt, observedOnEvent, onComplete);
    }

    // Route to SDK if this is an SDK session
    if (this.sdkService?.hasSession(sessionId)) {
      return this.sdkService.sendPrompt(sessionId, prompt, observedOnEvent, onComplete);
    }

    // Check registry for profile backend
    const entry = await this.registry.get(sessionId);
    if (!entry) {
      throw new Error(`Claude session not found: ${sessionId}`);
    }
    if (!entry.claudeSessionId) {
      throw new Error(`Registry entry for ${sessionId} is missing claudeSessionId`);
    }

    // If the session was created with sdk-subscription backend, delegate to SDK
    if (entry.claudeProfileBackend === 'sdk-subscription' && this.sdkService) {
      return this.sdkService.sendPrompt(sessionId, prompt, observedOnEvent, onComplete);
    }

    // Persist the user prompt
    await this.sessionStore.appendEntry(sessionId, {
      type: 'user',
      content: prompt,
      timestamp: Date.now(),
    });

    await this.registry.updateStatus(sessionId, 'running');

    const agentStartEvent: NormalizedEvent = {
      type: 'agent_start',
      sessionId,
      timestamp: Date.now(),
      data: { sessionId, claudeSessionId: entry.claudeSessionId },
    };
    try { observedOnEvent(agentStartEvent); } catch { /* non-fatal */ }

    const claudeSessionFile = resolveClaudeSessionPath(entry.cwd, entry.claudeSessionId);
    const isFollowUp = this.sessionsWithHistory.has(sessionId)
      || (entry.messageCount != null && entry.messageCount > 0)
      || existsSync(claudeSessionFile);

    // Resolve profile for direct CLI if one is configured
    let resolvedLaunch: ResolvedClaudeLaunch | undefined;
    let directProfile: ClaudeProfile | undefined;
    if (entry.claudeProfileId && this.profileManager) {
      try {
        directProfile = this.profileManager.requireProfile(entry.claudeProfileId);
        resolvedLaunch = resolveProfile(directProfile);
      } catch (err) {
        logger.warn(`[ClaudeService] Failed to resolve profile '${entry.claudeProfileId}':`, err instanceof Error ? err.message : err);
      }
    }

    // Spawn the process (profile-aware if resolvedLaunch is set)
    await this.processPool.spawn(
      {
        sessionId,
        claudeSessionId: entry.claudeSessionId,
        cwd: entry.cwd,
        model: entry.model ?? 'sonnet',
        prompt,
        isFollowUp,
        resolvedLaunch,
        effort: mapThinkingLevelToEffort(entry.thinkingLevel),
        sessionIdentity: sessionIdentityFromEntry(entry),
      },
      // onEvent: persist interesting events, capture confirmed session_id, and forward to caller
      async (event: NormalizedEvent) => {
        // On first turn, capture the session_id Claude actually used so --resume targets it correctly.
        // Contract 1.64.0: session_init always reports the id the CLI runs
        // under (the direct backend passes --session-id, so an equal id still
        // CONFIRMS the minted one is native) — record nativeSessionId on every
        // first-turn session_init, and rewrite claudeSessionId when the CLI
        // ignored the --session-id hint.
        if (event.type === 'session_init' && !this.sessionsWithHistory.has(sessionId)) {
          const confirmedSid = (event.data as Record<string, unknown>)?.sessionId as string | undefined;
          if (confirmedSid && confirmedSid !== entry.claudeSessionId) {
            logger.info(`[ClaudeService] Updating claudeSessionId for ${sessionId}: ${entry.claudeSessionId} → ${confirmedSid}`);
            await this.registry.upsert({ id: sessionId, sdkType: 'claude', cwd: entry.cwd, claudeSessionId: confirmedSid, nativeSessionId: confirmedSid });
            // Mutate entry so onComplete and future sends use the confirmed id
            entry.claudeSessionId = confirmedSid;
          } else if (confirmedSid && !entry.nativeSessionId) {
            await this.registry.upsert({ id: sessionId, sdkType: 'claude', cwd: entry.cwd, nativeSessionId: confirmedSid });
            entry.nativeSessionId = confirmedSid;
          }
        }
        try {
          await this.persistEvent(sessionId, event);
        } catch (persistErr) {
          logger.warn('[ClaudeService] Failed to persist event:', persistErr);
        }
        try {
          observedOnEvent(event);
        } catch { /* non-fatal */ }
      },
      // onComplete
      async (error?: Error) => {
        // Mark session as having history so future turns use --resume
        if (!error) {
          this.sessionsWithHistory.add(sessionId);
        } else {
          // Distinguish auth-expiry from other failures so the client can show
          // a "re-authenticate" affordance (`claude auth login`). See
          // `claude-auth-errors.ts`.
          const authExpired = isClaudeAuthError(error.message);
          const clientMessage = authExpired
            ? buildReauthMessage()
            : error.message;
          const errorCode = authExpired ? CLAUDE_AUTH_EXPIRED_CODE : undefined;
          // Tagging the error lets connection.ts recognise it as already
          // surfaced (it suppresses its own generic CLAUDE_ERROR) while still
          // emitting the closing agent_end.
          if (authExpired) (error as Error & { code?: string }).code = CLAUDE_AUTH_EXPIRED_CODE;

          // Leave a diagnostic trail in the session store for failed turns
          // (parity with the SDK backend; see `claude-sdk-opus-silent-fail`).
          try {
            await this.sessionStore.appendEntry(sessionId, {
              type: 'error', content: clientMessage, isError: true,
              code: errorCode, reauthRequired: authExpired || undefined,
              timestamp: Date.now(),
            });
          } catch (persistErr) {
            logger.warn('[ClaudeService] Failed to persist error entry:', persistErr);
          }
          // Emit an `error` event so the UI surfaces a visible toast (same path
          // the SDK backend uses), not just a silent stop. connection.ts maps
          // this to a session_event the client renders.
          try {
            observedOnEvent({
              type: 'error', sessionId, timestamp: Date.now(),
              data: { error: error.message, message: clientMessage, code: errorCode, reauthRequired: authExpired || undefined },
            });
          } catch { /* non-fatal */ }
        }
        try {
          await this.registry.updateStatus(sessionId, error ? 'error' : 'idle');
          // Update lastActivity
          await this.registry.upsert({
            id: sessionId,
            sdkType: 'claude',
            cwd: entry.cwd,
            lastActivity: new Date().toISOString(),
          });
        } catch (regErr) {
          logger.warn('[ClaudeService] Failed to update registry on complete:', regErr);
        }
        onComplete(error);
      },
    );
  }

  // ── API observers (origin-independent event fan-out) ──────────────────────

  addApiObserver(sessionId: string, observer: (event: NormalizedEvent) => void): void {
    let observers = this.apiObservers.get(sessionId);
    if (!observers) {
      observers = new Set();
      this.apiObservers.set(sessionId, observers);
    }
    observers.add(observer);
  }

  removeApiObserver(sessionId: string, observer: (event: NormalizedEvent) => void): void {
    const observers = this.apiObservers.get(sessionId);
    if (!observers) return;
    observers.delete(observer);
    if (observers.size === 0) this.apiObservers.delete(sessionId);
  }

  private emitApiObserverEvent(sessionId: string, event: NormalizedEvent): void {
    const observers = this.apiObservers.get(sessionId);
    if (!observers || observers.size === 0) return;
    for (const observer of observers) {
      try { observer(event); } catch { /* non-fatal */ }
    }
  }

  // ── Control ───────────────────────────────────────────────────────────────

  /** Abort the running prompt for a session. */
  abort(sessionId: string): void {
    if (this.hasChannelSession(sessionId)) {
      this.channelService?.abort(sessionId);
      return;
    }
    if (this.sdkService?.hasSession(sessionId)) {
      this.sdkService.abort(sessionId);
      return;
    }
    this.processPool.abort(sessionId);
  }

  /** Return true if a prompt is currently running for the session. */
  isRunning(sessionId: string): boolean {
    if (this.promptReservations.has(sessionId)) return true;
    if (this.hasChannelSession(sessionId)) {
      return this.channelService?.isRunning(sessionId) ?? false;
    }
    if (this.sdkService?.hasSession(sessionId)) {
      return this.sdkService.isRunning(sessionId);
    }
    return this.processPool.isActive?.(sessionId) ?? false;
  }

  async loadSessionHistory(sessionId: string) {
    if (this.hasChannelSession(sessionId)) {
      return this.channelService?.loadSessionHistory(sessionId) ?? [];
    }
    return this.sessionStore.loadHistory(sessionId);
  }

  /**
   * The backend a prompt for this session would actually execute on. Mirrors
   * sendPromptReserved routing: a live channel session wins, and an
   * sdk-subscription entry only runs on the SDK when the SDK service exists
   * (otherwise it would fall through to direct CLI).
   */
  executionBackend(entry: { id: string; claudeProfileBackend?: string }): ClaudeExecutionBackend {
    if (this.hasChannelSession(entry.id) || entry.claudeProfileBackend === 'channel') return 'channel';
    if (this.sdkService && (this.sdkService.hasSession(entry.id) || entry.claudeProfileBackend === 'sdk-subscription')) {
      return 'sdk-subscription';
    }
    return entry.claudeProfileBackend === 'cli-direct' ? 'cli-direct' : 'direct';
  }

  async getBackendMode(): Promise<'direct' | 'channel' | 'sdk'> {
    if (this.channelService && await this.channelService.isHealthy()) {
      return 'channel';
    }
    if (this.sdkService && await this.sdkService.isHealthy()) {
      return 'sdk';
    }
    return 'direct';
  }

  async getReplayEvents(sessionId: string): Promise<Array<Record<string, unknown>>> {
    const { historyToReplayEvents } = await import('./claude-history-replay.js');
    const history = await this.loadSessionHistory(sessionId);
    return historyToReplayEvents(history);
  }

  async setModel(sessionId: string, model: string): Promise<string> {
    if (this.hasChannelSession(sessionId)) {
      const result = await this.channelService!.setModel(sessionId, model);
      return normalizeClaudeModel(result);
    }

    const entry = await this.registry.get(sessionId);
    if (!entry) {
      throw new Error(`Claude session not found: ${sessionId}`);
    }
    const normalizedModel = normalizeClaudeModel(model);
    await this.registry.patchSessionMeta(sessionId, { model: normalizedModel });
    return normalizedModel;
  }

  setThinkingLevel(sessionId: string, level: string): void {
    if (this.hasChannelSession(sessionId)) {
      this.channelService?.setThinkingLevel(sessionId, level);
      return;
    }
    // SDK and CLI-direct backends apply effort per-prompt from the registry.
    // Persist the level so the next turn maps it to a Claude `--effort`/SDK
    // `options.effort` value. Fire-and-forget: the WS handler does not await.
    void this.registry.patchSessionMeta(sessionId, { thinkingLevel: level }).catch((err) => {
      logger.warn(`[ClaudeService] Failed to persist thinkingLevel for ${sessionId}:`, err instanceof Error ? err.message : err);
    });
  }

  // ── Queries ───────────────────────────────────────────────────────────────

  /** Concurrency cap and current use of a profile; undefined unless it is an SDK profile with a live service. */
  getProfileCapacity(profileId: string | undefined): ClaudeProfileCapacity | undefined {
    return profileId ? this.sdkService?.getProfileCapacity(profileId) : undefined;
  }

  /** Concurrency cap and current use of every enabled SDK profile. */
  getProfileCapacities(): ClaudeProfileCapacity[] {
    return this.sdkService?.getProfileCapacities() ?? [];
  }

  /** Return available profiles for model selector / API. */
  getProfiles(): ClaudeProfile[] {
    return this.profileManager?.listEnabledProfiles() ?? [];
  }

  /**
   * Find an enabled Claude SDK profile (Anthropic subscription) whose model
   * matches `model`. Used to resolve a bare Claude alias to the SDK backend
   * rather than the default profile.
   * Returns undefined if none matches (caller falls back to legacy direct).
   */
  private findNativeClaudeProfileId(model: string): string | undefined {
    if (!this.profileManager) return undefined;
    const isNative = (p: ClaudeProfile) =>
      p.backend === 'sdk-subscription' && p.model === model;
    return this.profileManager.listEnabledProfiles().find(isNative)?.id;
  }

  /** Return the profile manager (for profile resolution by ID). */
  getProfileManager(): ClaudeProfileManager | null {
    return this.profileManager;
  }

  async getSession(sessionId: string) {
    if (this.hasChannelSession(sessionId)) {
      return this.channelService?.getSession(sessionId);
    }
    return this.registry.get(sessionId);
  }

  async listSessions() {
    if (this.channelService && await this.channelService.isHealthy()) {
      return this.channelService.listSessions();
    }
    return this.registry.listBySdkType('claude');
  }

  // ── Pinning ─────────────────────────────────────────────────────────────

  async ensureSession(sessionId: string): Promise<boolean> {
    if (this.hasChannelSession(sessionId) || this.hasDirectSession(sessionId)) return true;
    const entry = await this.registry.get(sessionId).catch(() => null);
    if (entry && entry.sdkType === 'claude') {
      this.sessionsWithHistory.add(sessionId);
      return true;
    }
    return false;
  }

  pinSession(sessionId: string, claimId = 'web-ui'): boolean {
    if (this.hasChannelSession(sessionId)) {
      return this.channelService!.pinSession(sessionId, claimId);
    }
    if (!this.hasDirectSession(sessionId)) return false;
    const claims = this.pinClaims.get(sessionId) ?? new Set<string>();
    if (claims.has(claimId)) return true;
    if (claimId === 'web-ui') {
      const humanPinned = [...this.pinClaims.values()].filter((set) => set.has('web-ui')).length;
      if (humanPinned >= ClaudeService.MAX_PINNED_SESSIONS) return false;
    }
    claims.add(claimId);
    this.pinClaims.set(sessionId, claims);
    return true;
  }

  unpinSession(sessionId: string, claimId = 'web-ui'): boolean {
    if (this.hasChannelSession(sessionId)) {
      return this.channelService!.unpinSession(sessionId, claimId);
    }
    const claims = this.pinClaims.get(sessionId);
    if (!claims) return false;
    claims.delete(claimId);
    if (claims.size === 0) this.pinClaims.delete(sessionId);
    return true;
  }

  isSessionPinned(sessionId: string): boolean {
    if (this.hasChannelSession(sessionId)) {
      return this.channelService!.isSessionPinned(sessionId);
    }
    return (this.pinClaims.get(sessionId)?.size ?? 0) > 0;
  }

  hasSession(sessionId: string): boolean {
    return this.hasChannelSession(sessionId) || this.hasDirectSession(sessionId);
  }

  /**
   * Check if a session exists in the registry (async, for thorough lookups).
   */
  async sessionExistsInRegistry(sessionId: string): Promise<boolean> {
    const entry = await this.registry.get(sessionId);
    return entry?.sdkType === 'claude';
  }

  /**
   * Build session stats for the session info modal.
   */
  async getSessionStats(sessionId: string): Promise<{
    sessionId: string;
    cwd: string;
    sessionFile?: string;
    model: string | undefined;
    userMessages: number;
    assistantMessages: number;
    toolCalls: number;
    toolResults: number;
    totalMessages: number;
    tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
    cost: number;
    pinned: boolean;
    lastActivityAt: number | null;
  } | null> {
    if (this.channelService) {
      return this.channelService.getSessionStats(sessionId);
    }

    const entry = await this.registry.get(sessionId);
    if (!entry || entry.sdkType !== 'claude') return null;

    const history = await this.sessionStore.loadHistory(sessionId);

    let userMessages = 0;
    let assistantMessages = 0;
    let toolCalls = 0;
    let toolResults = 0;
    const totalTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

    for (const entry of history) {
      switch (entry.type) {
        case 'user': userMessages++; break;
        case 'assistant': assistantMessages++; break;
        case 'tool': toolCalls++; break;
        case 'tool_result': toolResults++; break;
        case 'meta': {
          const usage = entry.usage as { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } | undefined;
          if (usage) {
            totalTokens.input += usage.input_tokens ?? 0;
            totalTokens.output += usage.output_tokens ?? 0;
            totalTokens.cacheRead += usage.cache_read_input_tokens ?? 0;
            totalTokens.cacheWrite += usage.cache_creation_input_tokens ?? 0;
          }
          break;
        }
      }
    }
    totalTokens.total = totalTokens.input + totalTokens.output + totalTokens.cacheRead + totalTokens.cacheWrite;

    return {
      sessionId,
      cwd: entry.cwd,
      sessionFile: entry.path,
      model: entry.model,
      userMessages,
      assistantMessages,
      toolCalls,
      toolResults,
      totalMessages: userMessages + assistantMessages + toolCalls + toolResults,
      tokens: totalTokens,
      cost: 0,
      pinned: (this.pinClaims.get(sessionId)?.size ?? 0) > 0,
      lastActivityAt: (this.channelService as ClaudeChannelService | null)?.getLastActivityAt?.() ?? null,
    };
  }

  async getContextUsage(sessionId: string): Promise<{ contextWindow: number; tokens: number; percent: number } | null> {
    if (this.channelService) {
      return this.channelService.getContextUsage(sessionId);
    }
    return null;
  }

  // ── Private helpers ───────────────────────────────────────────────────────

  /**
   * Persist selected normalised events to the JSONL session store.
   */
  private async persistEvent(sessionId: string, event: NormalizedEvent): Promise<void> {
    const data = event.data as Record<string, unknown> | null | undefined;

    switch (event.type) {
      case 'message_update': {
        // Persist assistant text deltas as assistant entries
        const msgEvent = data?.assistantMessageEvent as
          | { type?: string; delta?: string }
          | undefined;
        if (msgEvent?.type === 'text_delta' && msgEvent.delta) {
          await this.sessionStore.appendEntry(sessionId, {
            type: 'assistant',
            content: msgEvent.delta,
            timestamp: event.timestamp,
          });
        }
        break;
      }

      case 'tool_execution_start': {
        await this.sessionStore.appendEntry(sessionId, {
          type: 'tool',
          toolName: data?.toolName as string | undefined,
          toolCallId: data?.toolCallId as string | undefined,
          toolInput: data?.args,
          timestamp: event.timestamp,
        });
        break;
      }

      case 'tool_execution_end': {
        // Extract the text content from the result for persistence
        const resultContent = data?.result as { content?: Array<{ type?: string; text?: string }> } | undefined;
        const textContent =
          resultContent?.content
            ? (resultContent.content as Array<{ type?: string; text?: string }>)
                .map((c) => c.text ?? '')
                .join('')
            : '';
        await this.sessionStore.appendEntry(sessionId, {
          type: 'tool_result',
          toolCallId: data?.toolCallId as string | undefined,
          toolOutput: textContent,
          isError: data?.isError as boolean | undefined,
          timestamp: event.timestamp,
        });
        break;
      }

      case 'agent_end': {
        await this.sessionStore.appendEntry(sessionId, {
          type: 'meta',
          usage: data?.usage,
          timestamp: event.timestamp,
        });
        break;
      }

      default:
        // Other events are not persisted individually
        break;
    }
  }
}

// ─── Singleton ────────────────────────────────────────────────────────────────

let claudeServiceInstance: ClaudeService | null = null;

export function getClaudeService(): ClaudeService {
  if (claudeServiceInstance === null) {
    claudeServiceInstance = new ClaudeService({
      claudeSessionDir: config.claudeSessionDir,
      registryPath: config.sessionRegistryPath,
      maxProcesses: config.maxClaudeProcesses,
      useChannel: config.claudeChannelEnabled,
      channelPluginDir: config.claudeChannelPluginDir,
      channelWsPort: config.claudeChannelWsPort,
      channelHookPort: config.claudeChannelHookPort,
      useSdk: config.claudeProfilesEnabled && config.claudeSdkEnabled,
      profilesPath: config.claudeProfilesPath,
      defaultProfileId: config.claudeDefaultProfile,
    });
  }
  return claudeServiceInstance;
}

// ─── Profile accessors ─────────────────────────────────────────────────────

/**
 * Return enabled Claude profiles for the model selector / API.
 * Returns empty when profiles are not enabled.
 */
export function getClaudeProfiles(): ClaudeProfile[] {
  const svc = getClaudeService();
  return svc.getProfiles();
}
