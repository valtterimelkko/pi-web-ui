/**
 * Internal API Type Definitions
 *
 * These types define the HTTP API contract for programmatic consumers
 * of the Pi Web UI backend. They are purpose-built for machine-to-machine
 * communication and are distinct from the WebSocket protocol types.
 */

import type { NormalizedEvent, ScreenView } from '@pi-web-ui/shared';
import type { CommandCodeEffort as NativeCommandCodeEffort } from '../command-code/command-code-model-catalog.js';
import type { PreflightFailure, PreflightSpec } from './dispatch-preflight.js';

export type CommandCodeEffort = NativeCommandCodeEffort;
export type CommandCodeModelStatus = 'runnable' | 'evidence-only' | 'unavailable';
export type CommandCodeAvailabilityStatus =
  | 'disabled'
  | 'executable_missing'
  | 'discovery_error'
  /** Retained for compatibility with older clients; no longer emitted by live discovery. */
  | 'version_mismatch'
  | 'exact_model_unavailable'
  | 'effort_capability_unknown'
  | 'available';
export interface CommandCodeCatalogueMetadata {
  availabilityStatus: CommandCodeAvailabilityStatus;
  checkedAt: string;
  source: 'live-discovery';
}

// ─── Verbosity levels ────────────────────────────────────────────────────────

/**
 * Verbosity controls how much detail the internal API returns.
 *
 * - `answers`: Return only the final assistant text when the turn completes.
 *   The consumer sees nothing while the agent is working. Best for voice/chat
 *   apps where intermediate tool chatter would be noise.
 *
 * - `tasks`: Stream lightweight status headlines while the agent works
 *   (e.g. "Running Bash...", "Reading file...") plus the final answer. The
 *   consumer sees what's happening but not raw tool input/output. Best for
 *   chat apps that want progress feedback without overwhelming detail.
 *
 * - `full`: Stream every normalized event — tool calls, results, thinking
 *   blocks, everything. Identical to what the web UI sees. Best for custom
 *   frontends that want full rendering control.
 */
export type Verbosity = 'answers' | 'tasks' | 'full';

export type PromptMode = 'prompt' | 'follow_up' | 'steer';

/** Thinking levels accepted by the contracted Internal API. */
export const THINKING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && (THINKING_LEVELS as readonly string[]).includes(value);
}

// ─── Session runtime ─────────────────────────────────────────────────────────

export type SessionRuntime = 'pi' | 'claude' | 'opencode' | 'antigravity' | 'commandcode' | 'devin';
export type RuntimeBackendMode = 'native' | 'direct' | 'channel' | 'server' | 'subprocess' | 'sdk' | 'stream-json' | 'acp';

// ─── API contract metadata ───────────────────────────────────────────────────

export const INTERNAL_API_MAJOR_VERSION = 'v1' as const;
export const INTERNAL_API_CONTRACT_VERSION = '1.73.1' as const;

// ─── Child completion block (C3a, contract 1.58.0) ───────────────────────────

/** Schema name required inside every completion block. Canonical constants and the zod schema live in `completion/completion-schema.ts`. */
export const COMPLETION_SCHEMA_NAME = 'pi-completion/v1' as const;
/** Fence info string that opens a completion block. */
export const COMPLETION_FENCE_INFO = 'completion' as const;
/** Maximum characters of block content between the fences. */
export const COMPLETION_BLOCK_MAX_CHARS = 16_384 as const;
/** Tail window scanned for the block (and kept by the run/turn text trackers). */
export const COMPLETION_PARSE_WINDOW_CHARS = 65_536 as const;

/** Structured completion block a child emits at the end of its task (C3a). */
export interface CompletionBlock {
  schema: typeof COMPLETION_SCHEMA_NAME;
  status: 'done' | 'blocked' | 'partial';
  summary?: string;
  commands?: Array<{ command: string; exitCode: number; note?: string }>;
  tests?: Array<{ name: string; result: 'pass' | 'fail' | 'skip'; note?: string }>;
  commits?: Array<{ sha: string; repo: string; subject?: string }>;
  filesChanged?: string[];
  openIssues?: string[];
  blockedReason?: string;
}

/** Typed completion-block parse failure. `fieldPath` names the first schema violation. */
export interface CompletionParseError {
  code: 'NO_BLOCK' | 'UNCLOSED_FENCE' | 'OVERSIZED_BLOCK' | 'MALFORMED_JSON' | 'SCHEMA_VIOLATION';
  message: string;
  fieldPath?: string;
}

/** Which delimiter matched (correction 01): the protocol fence, or the schema-tagged `json`/untagged tolerance. */
export type CompletionDelimiter = 'completion' | 'json-tagged';

export type CompletionParseResult =
  | { ok: true; block: CompletionBlock; delimiter: CompletionDelimiter }
  | { ok: false; error: CompletionParseError };

/** Where a captured completion came from: a receipted run, or a session turn observed without a receipt (goal-engine continuation turns). */
export type CompletionCaptureSource =
  | { runId: string }
  | { kind: 'session_turn'; agentEndAt: string };

/** Latest completion captured for a session (C3a), surfaced on `GET /sessions/:id`. */
export interface SessionCompletionSurface {
  source: CompletionCaptureSource;
  /** When the block was captured by the server. */
  capturedAt: string;
  /** Present when the capture came through a run receipt. */
  runtime?: SessionRuntime;
  /** Present when the latest block parsed and validated. Exactly one of `completion`/`completionError` is present. */
  completion?: CompletionBlock;
  /** Which delimiter matched (correction 01); present iff `completion` is. */
  delimiter?: CompletionDelimiter;
  /** Present when the latest block was found but failed to parse or validate. */
  completionError?: CompletionParseError;
}

/** Process-local diagnostics window; not durable history or filtered totals. */
export interface DiagnosticsRetention {
  processInstanceId: string;
  processStartedAt: string;
  retainedRecords: number;
  retainedBytes: number;
  maxRecords: number;
  maxBytes: number;
  evictedRecords: number;
  truncatedRecords: number;
  insertionFailures: number;
  tapFailures: number;
  oldestTs?: string;
  newestTs?: string;
}

/** Present only when response arrays were reduced to fit the HTTP byte cap. */
export interface DiagnosticsResponseTruncation {
  omittedLogs: number;
  omittedErrors: number;
  limitBytes: number;
}
export const INTERNAL_API_CONTRACT_NAME = 'pi-web-ui-internal-api' as const;
export const INTERNAL_API_CONTRACT_DOC = 'docs/INTERNAL-API-CONTRACT.md' as const;

export interface InternalApiContractInfo {
  name: typeof INTERNAL_API_CONTRACT_NAME;
  routePrefix: `/${typeof INTERNAL_API_MAJOR_VERSION}` | `/api/${typeof INTERNAL_API_MAJOR_VERSION}`;
  majorVersion: typeof INTERNAL_API_MAJOR_VERSION;
  contractVersion: typeof INTERNAL_API_CONTRACT_VERSION;
  stability: 'beta' | 'stable';
  contractDoc: typeof INTERNAL_API_CONTRACT_DOC;
}

export function getInternalApiContractInfo(
  routePrefix: InternalApiContractInfo['routePrefix'] = '/api/v1',
): InternalApiContractInfo {
  return {
    name: INTERNAL_API_CONTRACT_NAME,
    routePrefix,
    majorVersion: INTERNAL_API_MAJOR_VERSION,
    contractVersion: INTERNAL_API_CONTRACT_VERSION,
    stability: 'beta',
    contractDoc: INTERNAL_API_CONTRACT_DOC,
  };
}

// ─── Request types ───────────────────────────────────────────────────────────

export type RetentionMode = 'durable' | 'resident';

export interface RetentionLeaseRequest {
  mode: RetentionMode;
  ttlSeconds?: number;
  ownerId: string;
  label?: string;
}

export interface RetentionLeaseResponse {
  leaseId: string;
  mode: RetentionMode;
  ownerId: string;
  expiresAt: string;
}

export interface CommandCodeRoleAttestationRequest {
  role: 'conductor-root' | 'implementation-child';
  model: 'qwen/qwen3.8-max' | 'meta/muse-spark-1.2-contributor';
  effort?: CommandCodeEffort;
  cwd: string;
  worktreeRoot: string;
  leaseId: string;
  parentSessionId?: string;
  issuedAt: string;
  signature: string;
}

export interface CreateSessionRequest {
  runtime: SessionRuntime;
  cwd?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  /** Command Code-native effort; distinct from generic thinkingLevel. */
  effort?: CommandCodeEffort;
  source?: string;
  scenarioId?: string;
  ephemeral?: boolean;
  /**
   * Pin the session at creation time so idle/timeout eviction can't clean it
   * up. Unlike a long-horizon watch, this pins with no observation machinery —
   * a "set a longer task and walk away" guarantee. The pin is time-bounded
   * (see {@link pinTtlSeconds}); see the Internal API docs for the default/max TTL.
   */
  pin?: boolean;
  /** Pin lifetime in seconds. Defaults to 24h; clamped to a hard max (7d). */
  pinTtlSeconds?: number;
  /** Required source-owned retention; failure rolls back the unused session. */
  retention?: RetentionLeaseRequest;
  /** Claude-specific: select a provider profile by ID. */
  profileId?: string;
  /** Contract 1.27.0 goal function: arm a goal atomically with creation. */
  goal?: {
    objective: string;
    maxTurns?: number;
    verifyCommand?: string;
    minReviews?: number;
    budgetTokens?: number;
    budgetUsd?: number;
    modelVerifier?: string;
    autoContinue?: boolean;
  };
  /** Contract 1.34.0 child surfacing: parent linkage (X-Parent-Session header wins over this). */
  parentSessionId?: string;
  /** Contract 1.63.0 (step 1i.2 B): mark the body parentSessionId as a native
   *  parent id — an opaque native session id (e.g. a Claude Code session uuid)
   *  that must NOT resolve to a registry session; persisted (and surfaced) as
   *  parentSource "declared". */
  parentKind?: 'native';
  /** Contract 1.47.0 (Amendment 1): per-session Agent OS capture opt-in; absent = unspecified. */
  agentOsCapture?: 'enabled' | 'disabled';
  /** Contract 1.65.0 (command-centre step 1k): caller-declared class; only
   *  "validation" is storable (any other value is a 400 with a clear code) and
   *  the server may derive the same value from its own validation marker.
   *  Recorded once at creation; never clearable or changeable afterwards. */
  sessionClass?: 'validation';
  /** Contract 1.53.0 (C4): dispatch preflight spec (referenced paths + tools). The
   *  effective cwd is always preflighted on create regardless of this field. */
  preflight?: PreflightSpec;
  // TODO(remove once Agent OS drops the fields): accepted and ignored legacy role field.
  invocationRole?: 'conductor-root' | 'implementation-child';
  // TODO(remove once Agent OS drops the fields): accepted and ignored legacy attestation field.
  commandCodeAttestation?: unknown;
}

export interface SendPromptRequest {
  message: string;
  verbosity?: Verbosity;
  mode?: PromptMode;
  /**
   * Optional session-scoped idempotency key. A matching key and request
   * fingerprint reuses the existing run receipt within the documented TTL.
   */
  idempotencyKey?: string;
  /**
   * When true, follow_up requires an active streaming turn; idle sessions return
   * 409 SESSION_NOT_STREAMING instead of being promoted to a new turn.
   */
  requireActiveTurn?: boolean;
  /**
   * Contract 1.53.0 (C4): optional dispatch preflight for THIS prompt. Declared
   * referenced paths must exist and declared bare tool names must be executable
   * on the server PATH before the dispatch proceeds; otherwise 400
   * PREFLIGHT_FAILED and no turn starts. The session cwd is not re-checked here.
   */
  preflight?: PreflightSpec;
  /**
   * Fire-and-forget dispatch: run the pre-flight checks, kick off the turn, and
   * return `202 Accepted` immediately without waiting for it to complete. The
   * turn keeps running server-side; read results later via `/info` + `/transcript`.
   * Only valid with `verbosity=answers`. See the Internal API docs.
   */
  detach?: boolean;
}

// ─── Async / orchestration request types ─────────────────────────────────────

/**
 * Request body for POST /sessions/:id/transfer.
 *
 * Mirrors the WebSocket transfer_session_context message so the same
 * TransferService implementation can be reused.
 */
export interface TransferSessionRequest {
  /** Existing target session to receive the transcript. Mutually exclusive with createNew. */
  targetSessionId?: string;
  /** Create a fresh target session and transfer into it. */
  createNew?: boolean;
  /** Runtime for the new target session. Required when createNew is true. */
  targetRuntime?: SessionRuntime;
  /** CWD for the new target session. Defaults to source CWD when createNew. */
  targetCwd?: string;
  /** Transcript scope: recent items only, or full visible transcript. */
  scope?: 'visible_recent' | 'visible_full';
  /** Optional human-readable label for the source session in the handoff. */
  sourceDisplayName?: string;
}

export interface TransferSessionResponse {
  success: boolean;
  sourceSessionId: string;
  targetSessionId?: string;
  createdNewSession: boolean;
  targetSessionPath?: string;
  targetRuntime?: SessionRuntime;
  error?: {
    code: string;
    message: string;
  };
}

export interface BatchCreateEntry {
  runtime: SessionRuntime;
  cwd?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  /** Command Code-native effort; distinct from generic thinkingLevel. */
  effort?: CommandCodeEffort;
  /** Pin each created session at creation time (see CreateSessionRequest.pin). */
  pin?: boolean;
  pinTtlSeconds?: number;
  /** Command Code role binding; raw permission flags are never accepted. */
  invocationRole?: 'conductor-root' | 'implementation-child';
  commandCodeAttestation?: CommandCodeRoleAttestationRequest;
  /** Contract 1.47.0 (Amendment 1): per-session Agent OS capture opt-in; absent = unspecified. */
  agentOsCapture?: 'enabled' | 'disabled';
  /** Contract 1.53.0 (C4): dispatch preflight spec (referenced paths + tools); effective cwd always preflighted too. */
  preflight?: PreflightSpec;
  /** Contract 1.54.0 (C5, correction 01): per-entry parent linkage, same semantics
   *  as the single-create body field (header wins). */
  parentSessionId?: string;
  /** Contract 1.63.0 (step 1i.2 B): per-entry native parent marking — see
   *  CreateSessionRequest.parentKind. */
  parentKind?: 'native';
  /** Contract 1.65.0 (command-centre step 1k): per-entry caller-declared class;
   *  only "validation" is storable. */
  sessionClass?: 'validation';
}

export interface BatchCreateRequest {
  sessions: BatchCreateEntry[];
}

export interface BatchCreateResultItem {
  index: number;
  success: boolean;
  sessionId?: string;
  sessionPath?: string;
  runtime: SessionRuntime;
  model?: string;
  modelSelector?: string;
  executionInstanceId?: string;
  effort?: CommandCodeEffort;
  defaultEffort?: CommandCodeEffort;
  cwd?: string;
  pinned?: boolean;
  /** ISO timestamp of the pin's absolute expiry, when pinned. */
  pinnedUntil?: string;
  /** Contract 1.54.0 (C5, correction 01): lineage when the caller (or the entry)
   *  named a parent. Absent when unlinked. */
  parentSessionId?: string;
  parentSource?: 'header' | 'body' | 'bash' | 'peer' | 'declared';
  /** Contract 1.47.0 (Amendment 1): per-session Agent OS capture opt-in; absent = unspecified. */
  agentOsCapture?: 'enabled' | 'disabled';
  /** Contract 1.65.0 (command-centre step 1k): the class recorded at creation
   *  for this entry (declared or server-derived); absent = not validation. */
  sessionClass?: 'validation';
  /** Devin (lane D3): the entry's model has no level axis, so a requested
   *  thinkingLevel could not apply — created unchanged, said honestly. */
  thinkingLevelNote?: string;
  /** Contract 1.49.0: admission refusals (ADMISSION_CAPACITY_EXHAUSTED) carry reason + retryAfterSeconds. */
  /** Contract 1.53.0 (C4): preflight refusals (PREFLIGHT_FAILED) additionally carry failures[] ({kind,item,problem}). */
  error?: { code: string; message: string; reason?: string; retryAfterSeconds?: number; failures?: PreflightFailure[] };
}

export interface BatchCreateResponse {
  created: BatchCreateResultItem[];
  createdCount: number;
  failedCount: number;
}

export interface BatchPromptEntry {
  sessionId: string;
  message: string;
  /** Optional session-scoped idempotency key for this batch item. */
  idempotencyKey?: string;
}

export interface BatchPromptRequest {
  prompts: BatchPromptEntry[];
  /** When true (default), dispatch all prompts in parallel. */
  parallel?: boolean;
}

export interface BatchPromptResultItem {
  index: number;
  sessionId: string;
  success: boolean;
  content?: string;
  tokens?: { input: number; output: number; total: number };
  runId?: string;
  duplicate?: boolean;
  receipt?: RunReceipt;
  error?: { code: string; message: string; reason?: string; retryAfterSeconds?: number };
}

export interface BatchPromptResponse {
  results: BatchPromptResultItem[];
  successCount: number;
  failedCount: number;
}

export interface AggregateUsageRequest {
  sessionIds: string[];
}

export interface AggregateUsageResponse {
  sessionIds: string[];
  counted: string[];
  missing: string[];
  totals: {
    input: number;
    output: number;
    total: number;
    cost: number;
  };
  perSession: Array<{
    sessionId: string;
    runtime: SessionRuntime;
    input: number;
    output: number;
    total: number;
    cost: number;
  }>;
}

export interface PendingApprovalsResponse {
  sessionId: string;
  runtime: SessionRuntime;
  status: 'idle' | 'running';
  approvals: Array<{
    requestId: string;
    toolCallId: string;
    kind: 'ask_user_question';
    questions: unknown[];
    openedAt: string;
    expiresAt: string;
  }>;
  note?: string;
}

export interface WaitResponse {
  sessionId: string;
  status: 'idle' | 'running' | 'error' | 'timeout';
  waitedMs: number;
}

/** Bounded request/response read of the session event replay buffer (contract 1.24.0).
 * Returned by `GET /sessions/:id/events?mode=snapshot` — unlike the default mode
 * this always terminates, so non-streaming clients can call it safely. */
export interface SessionEventsSnapshotResponse {
  sessionId: string;
  mode: 'snapshot';
  count: number;
  events: NormalizedEvent[];
  /** Present only when retained replay history is known-incomplete. */
  replayStatus?: { incomplete: true; evictedEvents: number };
}

export interface TranscriptResponse {
  sessionId: string;
  runtime: SessionRuntime;
  scope: 'visible_recent' | 'visible_full';
  itemCount: number;
  truncated: boolean;
  /** Echoed caller window when `?limit=` was applied (additive since 1.25.0). */
  limit?: number;
  items: Array<{
    kind: 'user' | 'assistant' | 'tool';
    text: string;
    timestamp?: number;
    toolName?: string;
    toolPrimaryArg?: string;
  }>;
  source: {
    sessionId: string;
    displayName: string;
    sdkType: SessionRuntime;
    cwd: string;
    createdAt?: string;
    lastActivity?: string;
  };
}

/**
 * Response for `GET /sessions/:id/transcript?view=screen` — a faithful,
 * read-only projection of "what the user sees by default on screen" in the
 * session (visible messages, collapsed tool cards, summarized/collapsed
 * thinking, tool groups, skill placeholders). Additive to the existing
 * transcript behaviour; requested only when `view=screen` is passed.
 *
 * The structured `screenView` is the shared projection (single source of truth
 * shared with the client); `markdown` is the rendered "text screenshot" an
 * agent can read directly. Strictly read-only: never starts a session, sends a
 * prompt, or mutates state.
 */
export interface ScreenViewResponse {
  sessionId: string;
  runtime: SessionRuntime;
  view: 'screen';
  expanded: { tools: boolean; thinking: boolean };
  screenView: ScreenView;
  markdown: string;
  source: {
    sessionId: string;
    displayName: string;
    sdkType: SessionRuntime;
    cwd: string;
    createdAt?: string;
    lastActivity?: string;
  };
}

/**
 * Compact, read-only evidence bundle for agents starting a troubleshooting
 * session from any known session identifier. The default response deliberately
 * contains metadata, locators, one bounded process-local log slice, and a
 * durable receipt summary — not prompts, transcripts, tool payloads, or the
 * global operational snapshot.
 */
export interface SessionEvidenceResponse {
  sessionId: string;
  runtime: SessionRuntime;
  aliases: {
    internalId: string;
    path: string;
    claudeSessionId?: string;
    opencodeSessionId?: string;
    antigravityConversationId?: string;
    commandCodeNativeSessionId?: string;
  };
  status: SessionInfo['status'];
  backendMode?: RuntimeBackendMode;
  model?: string;
  cwd: string;
  messageCount: number;
  createdAt: string;
  lastActivity: string;
  executionInstanceId: string;
  effort?: CommandCodeEffort;
  defaultEffort?: CommandCodeEffort;
  /** Latest run-scoped usage observed from the matching terminal result, when available. */
  tokenUsage?: RunTokenUsage;
  activity: {
    status: SessionInfo['status'];
    lastActivity: string;
  };
  sources: {
    registryPath: string;
    runtime: Record<string, string>;
    commands: string[];
    /** Command Code only: bounded journal size/event-count evidence. */
    journal?: {
      exists: boolean;
      eventCount: number;
      byteSize: number;
      maxBytes: number;
      /** Most recent read-side projection stats for this server process. */
      lastProjection?: {
        at: string;
        inputCount: number;
        outputCount: number;
        collapsed: number;
      };
    };
  };
  diagnostics: {
    processLocal: true;
    expanded: boolean;
    records: Array<{
      ts: string;
      level: string;
      component: string;
      msg: string;
      requestId?: string;
      runId?: string;
      runtime?: string;
      executionInstanceId?: string;
      phase7PolicyVersion?: 'phase7-pi-shadow/v1';
      phase7Profile?: Phase7PiShadowProfile;
      phase7ReasonCodes?: Phase7PiShadowReasonCode[];
      phase7Affinity?: 'session';
      phase7AffinitySessionId?: string;
      phase7ResourceIdentity?: 'shared-service';
      phase7ResourceBoundary?: 'pi-control-process';
      phase7SessionScoped?: false;
      phase7ToolEventCount?: number;
      phase7DurationMs?: number;
      error?: { name: string; message: string };
    }>;
  };
  receiptSummary: {
    durable: true;
    count: number;
    latest?: RunReceipt;
  };
  /** Active source-owned leases only; owner ids and labels are never exposed here. */
  retention: {
    durableLeaseCount: number;
    residentLeaseCount: number;
    latestExpiryAt?: string;
  };
  /** Current adapter materialisation, not task progress or process quiescence. */
  residency: {
    state: 'materialized' | 'not_materialized' | 'unknown';
    observedAt: string;
  };
  /** Newest three compact durable run entries, bounded independently of expand=runs. */
  runChronology: SessionRunChronologyEntry[];
  warnings: string[];
  links: {
    info: string;
    diagnostics: string;
    transcript: string;
    screen: string;
    history: string;
  };
  /** Included only when explicitly requested with `expand=transcript`. */
  transcript?: TranscriptResponse;
  /** Included only when explicitly requested with `expand=screen`. */
  screen?: ScreenViewResponse;
  /** Included only when explicitly requested with `expand=runs`. */
  runReceipts?: RunReceipt[];
  /** Recent interactive-question control events observed for this session. */
  control?: {
    askUserQuestions: Array<{
      type: 'request' | 'closed';
      requestId: string;
      toolCallId: string;
      questions?: unknown[];
      reason?: 'answered' | 'cancelled' | 'timeout' | 'aborted' | 'disconnected' | 'turn_end';
      timestamp: number;
    }>;
  };
}

export interface SessionControlRequest {
  action: 'set_model' | 'set_thinking_level' | 'set_effort' | 'pin' | 'unpin' | 'acquire_retention' | 'renew_retention' | 'release_retention' | 'adopt';
  modelId?: string;
  level?: ThinkingLevel;
  effort?: CommandCodeEffort;
  /** Contract 1.40.0 `adopt`: parent session id (or path) to link the session under. */
  parentSessionId?: string;
  /** Contract 1.63.0 (step 1i.2 B): mark the adopt parent as a native session
   *  id (opaque, never resolved against the registry). */
  parentKind?: 'native';
  /** Contract 1.40.0 `adopt`/`adopt-native`: optional display label for the child card. */
  alias?: string;
  /** Contract 1.40.0 `adopt`/`adopt-native`: advisory caller-assigned role echoed in the response. */
  role?: string;
  /** Contract 1.40.0 `adopt-native`: runtime owning the native session artefact. */
  runtime?: SessionRuntime;
  /** Contract 1.40.0 `adopt-native`: native session id (file base name / conversation id). */
  nativeId?: string;
  /** Contract 1.40.0 `adopt-native`: working directory scoping the native artefact search. */
  cwd?: string;
  /**
   * Pin lifetime in seconds for the `pin` action. Defaults to 24h; clamped to a
   * hard max (7d). Re-pinning extends the deadline. The granted expiry is
   * returned as `pinnedUntil` on the response.
   */
  pinTtlSeconds?: number;
  retentionLeaseId?: string;
  ownerId?: string;
  retention?: RetentionLeaseRequest;
}

export interface ApprovalResponseRequest {
  approved: boolean;
  /**
   * Structured answers for a Claude SDK `AskUserQuestion` request, keyed by
   * exact question text (multi-select answers are comma-separated). Only
   * meaningful when the requestId is a pending AskUserQuestion.
   */
  answers?: Record<string, string>;
  /** Optional per-question annotations from the user. */
  annotations?: Record<string, { preview?: string; notes?: string }>;
  /** True when the user dismissed the AskUserQuestion without answering. */
  cancelled?: boolean;
  /** Reserved for future structured approval payloads. */
  value?: unknown;
}

// ─── Response types ──────────────────────────────────────────────────────────

export interface CreateSessionResponse {
  sessionId: string;
  sessionPath: string;
  runtime: SessionRuntime;
  /** Legacy create echo; profile-backed creation retains `profile:<id>` here. */
  model?: string;
  /** Canonical creation selector when it differs from the runtime model (for example profile:<id>). */
  modelSelector?: string;
  /** Model the session is actually bound to right now — never assume the echo. Additive since 1.25.0. */
  resolvedModel?: string;
  /** Honest binding report: `fallbackApplied` is true whenever no model was requested or the requested one could not be honoured. Additive since 1.25.0. */
  modelBinding?: { requested?: string; resolved: string; fallbackApplied: boolean };
  effort?: CommandCodeEffort;
  defaultEffort?: CommandCodeEffort;
  /** Configured runtime instance resolved for the created session. */
  executionInstanceId?: string;
  cwd: string;
  createdAt: string;
  /** Parent session linkage when the caller identified itself (contract 1.34.0). */
  parentSessionId?: string;
  /** Contract 1.54.0 (C5): which source produced the linkage. Absent when unlinked.
   *  Contract 1.63.0 (step 1i.2 B) adds "declared": the caller explicitly
   *  marked the parent native (an opaque native session id). */
  parentSource?: 'header' | 'body' | 'bash' | 'peer' | 'declared';
  /** Contract 1.47.0 (Amendment 1): per-session Agent OS capture opt-in; absent = unspecified. */
  agentOsCapture?: 'enabled' | 'disabled';
  /** Contract 1.65.0 (command-centre step 1k): the class recorded at creation
   *  (caller-declared "validation" or server-derived from the validation
   *  marker); absent = not validation. "child" is never stored or echoed —
   *  readers derive it from parentSessionId. */
  sessionClass?: 'validation';
  /** True when the session was pinned at creation (pin:true requested). */
  pinned?: boolean;
  /** ISO timestamp of the pin's absolute expiry, when pinned. */
  pinnedUntil?: string;
  /** Why a requested pin was not granted, when pinned is false. */
  pinReason?: 'PIN_LIMIT_REACHED';
  /** Source-owned required retention lease, when requested. */
  retention?: RetentionLeaseResponse;
}

export interface SessionInfo {
  sessionId: string;
  sessionPath: string;
  runtime: SessionRuntime;
  /** Configured runtime instance that handled this session. */
  executionInstanceId: string;
  cwd: string;
  /** Effective runtime model; a profile-backed Claude session may report `sonnet`. */
  model?: string;
  /** Canonical creation selector, additive for exact profile-backed routes. */
  modelSelector?: string;
  /** Model actually bound at creation, when it may differ from the requested echo. Additive since 1.25.0. */
  resolvedModel?: string;
  /** Honest binding report for session creation. Additive since 1.25.0. */
  modelBinding?: { requested?: string; resolved: string; fallbackApplied: boolean };
  effort?: CommandCodeEffort;
  defaultEffort?: CommandCodeEffort;
  status: 'idle' | 'running' | 'error';
  /** Live per-session liveness: true while the runtime has an in-flight turn, regardless of registry staleness. Additive since 1.25.0. */
  busy?: boolean;
  /** Pi only: true while `busy` is due to auto-compaction rather than a live turn
   *  (that turn's agent_end has already fired). Absent otherwise. Additive since 1.73.0. */
  compacting?: boolean;
  messageCount: number;
  firstMessage: string;
  createdAt: string;
  lastActivity: string;
  pinned?: boolean;
  /** ISO timestamp of an API pin's absolute expiry, when set. */
  pinnedUntil?: string;
  /** True when the web UI has archived this session (web UI preferences).
   *  Additive since 1.30.0. */
  archived?: boolean;
  /** Where this session came from, when known: the browser UI, the Internal
   *  API, native on-disk discovery (pi CLI sessions found by the
   *  SessionWatcher), or 'unknown' for entries created before origin
   *  tracking. Additive since 1.30.0. */
  source?: 'browser' | 'internal-api' | 'native-discovered' | 'unknown';
  /** Parent session linkage when known (display-only). Additive since 1.54.0 (C5). */
  parentSessionId?: string;
  /** Which source produced the linkage. Additive since 1.54.0 (C5); "declared"
   *  (a native-marked parent, contract 1.63.0 step 1i.2 B) since 1.63.0. */
  parentSource?: 'header' | 'body' | 'bash' | 'peer' | 'declared';
  /** Contract 1.64.0 (census Q1): the id the runtime's OWN process/transcript
   *  runs under, once the runtime has reported it (Claude: the CLI session id;
   *  Antigravity: the agy conversation id; OpenCode/Command Code: their
   *  server-side ids). Absent before the first confirmed turn — a Pi Web UI
   *  minted placeholder is never surfaced as native. On `GET /sessions/:id`
   *  this corrects the pre-1.64.0 Claude behaviour of echoing the Pi Web UI
   *  registry session id, which duplicated `sessionId`. */
  nativeSessionId?: string;
  /** Contract 1.65.0 (command-centre step 1k): the session's class, recorded
   *  once at creation. "validation" is the only value; absence = not
   *  validation. "child" is derived from parentSessionId by readers, never
   *  stored. */
  sessionClass?: 'validation';
}

/** One natively-discovered (direct-CLI) session returned by the bounded
 *  read-only `GET /sessions/native` scan. Additive since 1.30.0. */
export interface NativeSessionItem {
  runtime: Exclude<SessionRuntime, 'pi'>;
  /** Absolute path of the native session artefact on disk. */
  nativePath: string;
  /** File mtime as ISO timestamp — the best proxy for last activity. */
  mtime: string;
  /** File size in bytes. */
  size: number;
  /** Working directory decoded from the native store layout, when derivable. */
  cwd?: string;
  /** True when this native session is already known to the pi-web-ui registry. */
  knownInRegistry: boolean;
  /** Registry session id when knownInRegistry is true. */
  registrySessionId?: string;
  /** Contract 1.65.0: the registry-recorded class when knownInRegistry is true
   *  and the registry entry carries one ("validation"; absent = not
   *  validation). Unknown native sessions carry no class. */
  sessionClass?: 'validation';
  /** Best-effort bounded first-message/title preview extracted from the
   *  native artefact. Absent when the format carries no readable preview
   *  (e.g. antigravity conversation databases). */
  preview?: string;
  /** Contract 1.69.0: devin only — the session's name in the shared store
   *  (`nativePath` is the store, common to every devin session). */
  sessionName?: string;
}

export interface NativeSessionsResponse {
  sessions: NativeSessionItem[];
  /** True when more native candidates existed than the limit allowed. */
  truncated: boolean;
  /** Per-root scan accounting for observability. */
  scannedRoots: Array<{ runtime: string; root: string; considered: number }>;
}

export interface SessionDetail extends SessionInfo {
  backendMode?: RuntimeBackendMode;
  /** Contract 1.47.0 (Amendment 1): per-session Agent OS capture opt-in; absent = unspecified. */
  agentOsCapture?: 'enabled' | 'disabled';

  /** Authoritative answer to "is this session retention-protected, and until when?". Additive since 1.25.0. */
  retention?: {
    protected: boolean;
    leases: Array<{ leaseId: string; mode: 'durable' | 'resident'; expiresAt: string }>;
    latestExpiryAt?: string;
  };
  /** Contract 1.58.0 (C3a): the latest completion block (or parse error) captured for this session, from a run receipt or from a receipt-less session turn (e.g. a goal-engine continuation), with its source and capture time. Absent when no block was ever observed. */
  latestCompletion?: SessionCompletionSurface;
  /** Latest run-scoped usage observed from a terminal result, when available. */
  tokenUsage?: RunTokenUsage;
  sessionFile?: string;
  tokens?: {
    input: number;
    output: number;
    total: number;
  };
  cost?: number;
  context?: {
    contextWindow?: number;
    used?: number;
    percent?: number;
  };
  stats?: {
    userMessages: number;
    assistantMessages: number;
    toolCalls: number;
    toolResults: number;
    totalMessages: number;
  };
  lastActivityAt?: number | null;
}

export interface SessionHistoryResponse {
  sessionId: string;
  runtime: SessionRuntime;
  events: Array<Record<string, unknown>>;
}

/** Contract 1.40.0: link an existing registered session under a parent (display-only). */
export interface AdoptSessionResponse {
  success: boolean;
  childSessionId: string;
  parentSessionId: string;
  /** Contract 1.63.0 (step 1i.2 B, correction round 1): "declared" when the
   *  parent was adopted as native-marked, "header" for a header-sourced
   *  managed adoption; absent otherwise (managed adoption as on 1.40.0). */
  parentSource?: 'header' | 'declared';
  runtime: string;
  alias?: string;
  role?: string;
}

/** Contract 1.40.0: register an unmanaged native CLI session artefact as a linked child. */
export interface AdoptNativeSessionResponse {
  success: boolean;
  sessionId: string;
  runtime: string;
  parentSessionId?: string;
  /** Contract 1.54.0 (C5): which source produced the linkage. Absent when unlinked. */
  parentSource?: 'header' | 'body' | 'bash' | 'peer';
  /** Whether the registry entry was created fresh or an existing entry was adopted. */
  adopted: 'created' | 'existing';
  nativePath?: string;
  cwd?: string;
  alias?: string;
  role?: string;
  /** Contract 1.65.0 (command-centre step 1k): the class recorded for the
   *  CREATED registry entry (declared or server-derived); absent otherwise. */
  sessionClass?: 'validation';
}

export interface SessionControlResponse {
  success: boolean;
  action: SessionControlRequest['action'];
  modelId?: string;
  level?: string;
  effort?: CommandCodeEffort;
  defaultEffort?: CommandCodeEffort;
  /** Contract 1.40.0 `adopt`: the linked child session id. */
  childSessionId?: string;
  /** Contract 1.40.0 `adopt`: the parent session id the child was linked under. */
  parentSessionId?: string;
  /** Contract 1.40.0 `adopt`: the child's runtime. */
  runtime?: string;
  /** Contract 1.63.0 (correction round 1): the `adopt` linkage source —
   *  "declared" for a native-marked parent, "header" for a header-sourced
   *  managed adoption; absent otherwise. */
  parentSource?: 'header' | 'declared';
  /** Contract 1.40.0 `adopt`: echo of the caller-provided display label. */
  alias?: string;
  /** Contract 1.40.0 `adopt`: echo of the caller-provided advisory role. */
  role?: string;
  pinned?: boolean;
  /** ISO timestamp of the pin's absolute expiry, when pinned. */
  pinnedUntil?: string;
  /** Why a requested pin was not granted, when pinned is false. */
  pinReason?: 'PIN_LIMIT_REACHED';
  retention?: RetentionLeaseResponse;
}

export interface ApprovalResponseResult {
  success: boolean;
  approved: boolean;
  /** True when an AskUserQuestion was actually resolved by the SDK. */
  resolved?: boolean;
  kind?: 'ask_user_question';
  /** Session whose pending callback was resolved, when known. */
  sessionId?: string;
  /** Canonical requestId of the resolved question, when known. */
  requestId?: string;
  /** SDK toolUseId / toolCallId of the resolved question, when known. */
  toolCallId?: string;
}

export interface ListSessionsResponse {
  sessions: SessionInfo[];
}

export interface CapacityPressureAverage {
  avg10: number;
  avg60: number;
  avg300: number;
}

/** Response shape for GET /api/v1/capacity. Kept explicit so consumers can
 * distinguish execution admission from control, PID, host, and cgroup truth. */
export interface CapacityResponse {
  available: boolean;
  reason?: 'global_limit' | 'runtime_limit' | 'memory_pressure' | 'pid_pressure' | 'host_memory_pressure' | 'heap_pressure' | 'event_loop_lag' | 'draining';
  activeTurns: number;
  maxActiveTurns: number;
  interactiveReserve: number;
  apiTurnLimit: number;
  controlReserve: number;
  executionCapacity: number;
  controlAvailable: boolean;
  emergencyMode: boolean;
  retryAfterSeconds: number;
  memory: {
    currentBytes: number;
    limitBytes: number;
    headroomBytes: number;
    minimumHeadroomBytes: number;
    highBytes?: number;
    source?: 'service' | 'root' | 'process-rss';
    reservedBytesPerTurn: number;
    projectedHeadroomBytes: number;
  };
  runtimes: Record<string, { activeTurns: number; maxActiveTurns: number; stalledRuns?: number }>;
  /** Contract 1.61.0: per Claude SDK profile concurrency cap and current use. */
  claudeProfiles?: Array<{ profileId: string; maxConcurrent: number; active: number }>;
  classes?: Record<string, { active: number }>;
  pids?: { current?: number; max?: number; source?: 'service' | 'root' | 'process-rss'; pressure?: boolean; reservedPidsPerTurn?: number };
  host?: {
    memAvailableBytes?: number;
    memTotalBytes?: number;
    psi?: { memory?: { some?: CapacityPressureAverage; full?: CapacityPressureAverage }; cpu?: { some?: CapacityPressureAverage; full?: CapacityPressureAverage }; io?: { some?: CapacityPressureAverage; full?: CapacityPressureAverage } };
    source?: 'host';
    hostPressure?: boolean;
    hostMinimumHeadroomBytes?: number;
    telemetryAvailable?: boolean;
  };
  memoryEvents?: { oom?: number; oomKill?: number; high?: number; source: 'service' | 'root' | 'process-rss' };
  admissionConfig?: { explicitKnobs: string[]; prodFallbackKnobs: string[] };
  stalledRuns?: number;
  quarantinedRuns?: number;
  /** Contract 1.59.0 (L1): age in ms of the oldest quarantined admission lease (cessation never confirmed; slot held). Absent when nothing is quarantined. */
  quarantinedOldestAgeMs?: number;
  oldestActiveRunStartedAt?: string;
  control?: { inFlight: number; queued: number };
  /** Contract 1.49.0 (B2): session disposal (DELETE, abort) has its own lane, exempt from the critical floor. */
  disposalLane?: { inFlight: number; queued: number };
  disposalOwners?: Record<string, number>;
  /** Contract 1.49.0 (B2): projected V8 heap against heap_size_limit (hysteresis band). */
  heap: {
    usedBytes: number;
    limitBytes: number;
    projectedBytes: number;
    reservedBytesPerTurn: number;
    pressureFraction: number;
    recoveryFraction: number;
    pressureBytes: number;
    recoveryBytes: number;
    pressure: boolean;
    source: 'v8' | 'validation-override';
  };
  /** Contract 1.49.0 (B2): sustained event-loop lag from A2 readings (hysteresis band). */
  eventLoopLag: {
    thresholdMs: number;
    recoveryMs: number;
    sustainedReadings: number;
    consecutiveHighReadings: number;
    pressure: boolean;
    telemetryAvailable: boolean;
    stale: boolean;
    lastP99Ms?: number;
    lastReadingAt?: string;
    source?: 'a2' | 'validation-override';
  };
  /** Contract 1.49.0 (B4 seam): non-null while the server drains before a restart. */
  draining: { since: string; reason: string } | null;
}

export interface PromptResponse {
  sessionId: string;
  /** Run identity for this prompt dispatch. */
  runId: string;
  messageId?: string;
  content: string;
  tokens?: {
    input: number;
    output: number;
    total: number;
  };
  cost?: number;
  turnComplete: boolean;
  /** Requested prompt mode. */
  mode?: PromptMode;
  /** Actual dispatch mode after state-aware decisions. */
  dispatchMode?: PromptMode;
}

export type RunReceiptStatus =
  | 'accepted'
  | 'queued'
  | 'started'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

/** Headline work-state: distinguishes "the turn ended" from "the dispatched work finished". Additive since 1.25.0. */
export type RunWorkState = 'running' | 'completed' | 'turn_ended_unconfirmed' | 'failed' | 'cancelled' | 'interrupted';

/**
 * Why the watchdog terminalised a run.
 *
 * `idle` — a turn was producing eligible activity and then stopped for longer
 *          than the idle window.
 * `absolute` — the run hit its hard ceiling regardless of activity.
 * `no_activity` — the idle window elapsed and the run had never produced a
 *          single eligible activity event or any output evidence. The run was
 *          accepted (and may have been marked started) but nothing ever
 *          executed under it, so "idle" would assert a turn that never ran.
 *          For a watch wake this is a lost wake, not a stalled turn.
 *
 * Additive since 2026-09-15; see `run-stall-classification.test.ts`.
 */
export type RunStallReason = 'idle' | 'absolute' | 'no_activity';
export type RunCessationState = 'confirmed' | 'unconfirmed' | 'unknown';
export const RUN_TERMINAL_REASON_ALLOWLIST: ReadonlySet<string> = new Set(['api_error_grace']);

export type RunCessationBasis =
  | 'terminal_signal'
  | 'synthetic_terminal_signal'
  | 'documented_handler_return'
  | 'resource_quiescence'
  | 'watchdog'
  | 'server_restart'
  | 'no_terminal_signal';

/** Low-cardinality, payload-free evidence for the latest eligible run event. */
export interface RunActivityObservation {
  eventType: string;
  /** Runtime event time when valid; otherwise the server observation time. */
  occurredAt: string;
  /** Time Pi Web UI observed the event for this accepted run. */
  observedAt: string;
}

/** A terminal event observation. It annotates terminal state and never reopens it. */
export interface RunTerminalObservation {
  type: 'agent_end';
  occurredAt: string;
  observedAt: string;
  origin: 'runtime_or_adapter' | 'synthetic';
  reason?: string;
  /** True when the receipt was already terminal when this evidence arrived. */
  late: boolean;
}

export interface RunWatchdogEvidence {
  reason: RunStallReason;
  decidedAt: string;
  idleTimeoutMs: number;
  absoluteTimeoutMs: number;
  /**
   * C2 (contract 1.57.0): present on NEVER_STARTED decisions — the start
   * window that elapsed with no runtime activity (the idle window did not
   * decide this terminal state).
   */
  startWindowMs?: number;
}

export interface RunCessationEvidence {
  state: RunCessationState;
  basis: RunCessationBasis;
  observedAt: string;
}

/**
 * Lane A (W1): what is known about DELIVERY of an accepted run's message.
 *
 * Absence of events is not proof that nothing executed — a runtime may hold a
 * message in a FIFO queue and run it minutes later. This evidence records the
 * delivery fact separately from execution evidence so a caller (and an operator
 * notice) can tell "provably never left the queue" from "queued and then
 * unobservable":
 *
 *  - `queued` — accepted into a runtime-side FIFO queue; nothing dispatched.
 *  - `dispatched` — the runtime dequeued it and started the turn (the start
 *    clock begins here, not at acceptance).
 *  - `cancelled_before_dispatch` — proven removed from the queue; it will
 *    never execute under this run.
 *  - `unconfirmed` — queued, then delivery could not be established either
 *    way (disconnect, registry failure, targeted cancel raced the dequeue).
 *    Unknown must never imply "safe to retry".
 *  - `late_terminal_observed` — recorded as never dispatched/cancelled, then a
 *    terminal event arrived anyway. Both facts are kept: the terminal status is
 *    not reopened, and the contradiction is named rather than smoothed over.
 */
export type RunDeliveryState =
  | 'queued'
  | 'dispatched'
  | 'cancelled_before_dispatch'
  | 'unconfirmed'
  | 'late_terminal_observed';

/** Why the delivery evidence says what it says (low-cardinality, bounded).
 *  `dispatch_barrier_expired`: a service reservation whose awaited dispatch
 *  barrier never completed; the acceptance ceiling fenced it as UNCONFIRMED. */
export type RunDeliveryBasis =
  | 'follow_up_queue'
  | 'dequeue'
  | 'targeted_removal'
  | 'follow_up_race'
  | 'queue_state_unknown'
  | 'memory_queue_lost_at_restart'
  | 'late_terminal'
  | 'dispatch_barrier_expired';

export interface RunDeliveryEvidence {
  state: RunDeliveryState;
  basis: RunDeliveryBasis;
  observedAt: string;
}

/**
 * Durable, bounded liveness evidence for one accepted Internal API run.
 * It describes what Pi Web UI observed; it is not semantic task completion or
 * proof that arbitrary nested/external work has quiesced.
 */
export interface RunLivenessEvidence {
  activityPolicyVersion: 'run-activity-v1';
  idleTimeoutMs: number;
  absoluteTimeoutMs: number;
  lastEligibleActivity?: RunActivityObservation;
  watchdog?: RunWatchdogEvidence;
  terminalObservations?: RunTerminalObservation[];
  cessation: RunCessationEvidence;
  /**
   * Lane A (W1): delivery fact for queue-capable runtimes. Absent on receipts
   * accepted before this evidence existed and on runtimes with no queue.
   * Additive and optional: consumers that ignore it behave exactly as before.
   */
  delivery?: RunDeliveryEvidence;
}

/**
 * Bounded, run-scoped provider usage. Session/context totals are deliberately
 * not interchangeable with this evidence: Command Code usage is accepted only
 * from its matching terminal result frame.
 */
export interface RunTokenUsage {
  scope: 'run';
  source: 'commandcode-terminal-result-v1';
  input: number;
  output: number;
  total: number;
}

/**
 * Payload-free evidence of normalized assistant/tool output observed for one
 * run. It distinguishes a completed run with no text from a run whose output
 * could not be classified, without judging answer quality.
 */
export interface RunOutputEvidence {
  policyVersion: 'run-output-v1';
  source: 'normalized-events-v1';
  assistantMessages: number;
  assistantTextBlocks: number;
  assistantTextChars: number;
  toolCalls: number;
  disposition: 'text' | 'no-text' | 'unknown';
}

/** Compact default session-evidence projection; full counts remain on receipts and expand=runs. */
export type SessionRunChronologyEntry = Pick<RunReceipt,
  'runId' | 'status' | 'acceptedAt' | 'startedAt' | 'agentEndAt' | 'terminalAt' | 'errorCode' | 'liveness' | 'tokenUsage'
> & { outputEvidence?: Pick<RunOutputEvidence, 'disposition'> };

/** Server-owned Phase 7 shadow profile for Pi Internal API prompts. */
export type Phase7PiShadowProfile = 'standard' | 'heavy' | 'long-horizon';

/** Bounded explanations for the shadow profile; never contains prompt text. */
export type Phase7PiShadowReasonCode =
  | 'default_standard'
  | 'message_tool_signal'
  | 'message_fork_or_memory_signal'
  | 'prompt_size_threshold'
  | 'tool_event_threshold'
  | 'turn_duration_threshold';

export interface Phase7PiShadowAffinity {
  kind: 'session';
  sessionId: string;
  ownership: 'server-owned';
}

/**
 * Honest identity for the pre-containment Pi path. It explicitly says that the
 * session is still inside the shared control process; it is not a per-session
 * cgroup or worker identity.
 */
export interface Phase7PiShadowResourceIdentity {
  kind: 'shared-service';
  boundary: 'pi-control-process';
  ownership: 'server-owned';
  sessionScoped: false;
}

export interface Phase7PiShadowEvidence {
  promptBytes: number;
  toolEventCount: number;
  durationMs?: number;
}

export interface Phase7PiShadowClassification {
  policyVersion: 'phase7-pi-shadow/v1';
  mode: 'shadow';
  profile: Phase7PiShadowProfile;
  reasonCodes: Phase7PiShadowReasonCode[];
  affinity: Phase7PiShadowAffinity;
  resourceIdentity: Phase7PiShadowResourceIdentity;
  evidence: Phase7PiShadowEvidence;
}

export interface RunReceipt {
  runId: string;
  sessionId: string;
  runtime: SessionRuntime;
  executionInstanceId: string;
  /** Effective runtime model used by the run. */
  model?: string;
  /** Model actually bound at dispatch after any rehydration re-bind. Additive since 1.33.0. */
  servedModel?: string;
  /** True when dispatch re-applied the stored binding because the live session had drifted. Additive since 1.33.0. */
  modelRebound?: boolean;
  /** Canonical creation selector bound to the run, when distinct from model. */
  modelSelector?: string;
  /** Native Command Code effort binding; never mapped to thinkingLevel. */
  effort?: CommandCodeEffort;
  defaultEffort?: CommandCodeEffort;
  /** Run-scoped provider usage from the matching terminal result, when measured. */
  tokenUsage?: RunTokenUsage;
  /** Payload-free normalized-event output evidence; additive since 1.19.0. */
  outputEvidence?: RunOutputEvidence;
  /**
   * Contract 1.47.0: last assistant text of the run (the text after its last
   * tool call, else the last non-empty assistant text), tail-truncated to 4096
   * characters. Absent when no assistant text was observed for the run.
   */
  finalText?: string;
  /** Contract 1.47.0: true when `finalText` was tail-truncated; present iff `finalText` is. */
  finalTextTruncated?: boolean;
  /** Contract 1.58.0 (C3a): the parsed completion block from the run's final assistant text, when the run's output contained one and it parsed. Absent otherwise (additive). */
  completion?: CompletionBlock;
  /** Contract 1.58.0 (C3a, correction 01): which delimiter matched — the `completion` protocol fence or the schema-tagged `json`/untagged tolerance. Present iff `completion` is; lets parents and R3 count how often the fallback is used. */
  completionDelimiter?: CompletionDelimiter;
  /** Contract 1.58.0 (C3a): typed parse failure for a completion block found in the run's output but rejected (malformed JSON, schema violation, oversized, unclosed). Absent when no block was found or the block parsed. */
  completionError?: CompletionParseError;
  /** Requested prompt mode (prompt / follow_up / steer). */
  mode?: PromptMode;
  /** Actual dispatch mode after state-aware promotion/rejection decisions. */
  dispatchMode?: PromptMode;
  status: RunReceiptStatus;
  acceptedAt: string;
  startedAt?: string;
  agentEndAt?: string;
  terminalAt?: string;
  /** Top-level mirror of `liveness.cessation` so consumers need not dig two levels down. Additive since 1.25.0. */
  cessation?: { state: RunCessationState; basis: string; observedAt: string };
  /** Honest headline state: `completed` only when cessation is confirmed; a stop signal without confirmed cessation reports `turn_ended_unconfirmed`. Additive since 1.25.0. */
  workState?: RunWorkState;
  /** Stable wire error code for failed or restart-interrupted runs. */
  errorCode?: string;
  /** Why a restart interrupted the run: `drain_timeout` = a drain-then-restart announced the cut-off (B4, 1.51.0); `server_restart` = unplanned. */
  interruptionReason?: 'server_restart' | 'drain_timeout';
  /** Durable, payload-free liveness and recovery evidence (contract >= 1.14.0). */
  liveness?: RunLivenessEvidence;
  /** Additive Phase 7 Pi-only shadow classification evidence. */
  phase7Shadow?: Phase7PiShadowClassification;
  /** End of the idempotency replay window, when a key was supplied. */
  idempotencyExpiresAt?: string;
}

export interface DetachedPromptResponse {
  sessionId: string;
  runId: string;
  detached: true;
  status: 'accepted';
  /** Requested prompt mode. */
  mode?: PromptMode;
  /** Actual dispatch mode after state-aware decisions. */
  dispatchMode?: PromptMode;
}

/** Response returned when a prompt retry reuses an existing idempotent run. */
export interface DuplicatePromptResponse {
  sessionId: string;
  runId: string;
  duplicate: true;
  receipt: RunReceipt;
  detached?: true;
}

export type PromptDispatchResponse = PromptResponse | DuplicatePromptResponse | DetachedPromptResponse;

export interface ModelInfo {
  id: string;
  /** Exactly what POST /sessions accepts for this entry — copy, never construct. */
  selector?: string;
  displayName?: string;
  provider?: string;
  contextWindow?: number;
  aliases?: string[];
  /** Whether the model exposes a reasoning/thinking capability. */
  reasoning?: boolean;
  /** Whether the server permits new sessions for this discovered model. */
  runnable?: boolean;
  /** Explicit catalogue status; visibility is independent from execution authority. */
  status?: CommandCodeModelStatus;
  /** Whether the separately gated browser surface permits this model. */
  browserRunnable?: boolean;
  /** Runtime-resolved model-specific levels. Pi populates this from its SDK catalogue. */
  thinkingLevels?: string[];
  /** Command Code-native model-specific effort support. */
  supportsEffort?: boolean;
  effortLevels?: string[];
  defaultEffort?: string;
  /** Runtime catalogue freshness/source, shared by all Command Code projections. */
  catalogue?: CommandCodeCatalogueMetadata;
  /** Contract 1.61.0: for Claude profile entries, the profile's concurrent-turn cap. */
  maxConcurrent?: number;
  /** For Claude profile entries: the backend that drives this profile. */
  backend?: 'sdk-subscription' | 'cli-direct' | 'channel';
  /** For Claude profile entries: the underlying model alias (sonnet/opus/haiku). */
  claudeModel?: string;
  /** Devin (ruling 01): additive cost projection — the CLI's `Free` tier flag
   *  plus the raw price text. Informational, never a gate. */
  pricing?: { free: boolean; raw: string; costTier?: string };
  /** Devin: catalogue flag from the CLI (is_new). */
  isNew?: boolean;
  /** Devin: catalogue flag from the CLI (is_beta). */
  isBeta?: boolean;
  /** Devin (lane D3): the family base id — the id minus its trailing level
   *  token, or the id itself when the model has no level axis. */
  family?: string;
  /** Devin (lane D3): display name without the level word (e.g. "SWE-2 Flash"). */
  familyName?: string;
}

export interface ModelsResponse {
  models: {
    pi: ModelInfo[];
    claude: ModelInfo[];
    opencode: ModelInfo[];
    /** Optional Internal-API-only runtime; absent from older servers/clients. */
    commandcode?: ModelInfo[];
    /** Devin over ACP (DEVIN_ENABLED); absent from older servers/clients. */
    devin?: ModelInfo[];
  };
  /** Additive runtime catalogue freshness metadata. */
  catalogueMetadata?: Partial<Record<SessionRuntime, CommandCodeCatalogueMetadata>>;
}

/** Result of POST /api/v1/models/refresh. Ids only — never any credentials. */
export interface RefreshModelsResponse {
  available: boolean;
  cacheWarmed: boolean;
  recycled: boolean;
  recycleDeferred: boolean;
  /** Pi runtime: whether the catalogue was registered into the live registry. */
  registered?: boolean;
  runningSessions: number;
  providerCount: number;
  modelCount: number;
  diff: {
    addedModels: string[];
    removedModels: string[];
    addedProviders: string[];
    removedProviders: string[];
    changed: boolean;
  };
  snapshotPath: string;
  generatedAt: string;
  /** Which runtime catalogue was refreshed. */
  runtime?: 'opencode' | 'pi';
}

export interface RuntimeCapabilities {
  available: boolean;
  /**
   * Whether the operator has enabled this runtime (e.g. OpenCode via
   * `OPENCODE_ENABLED`). Distinct from `available`: a runtime can be installed
   * and healthy yet intentionally disabled. When `enabled` is `false` the
   * runtime is advertised as unavailable and new work is refused rather than
   * silently substituted. Optional only for backward-compatible decoding;
   * responses always include it. Added in contract 1.15.0.
   */
  enabled?: boolean;
  backendMode: RuntimeBackendMode;
  supportsFollowUp: boolean;
  /** Semantics of `mode: "follow_up"` for this runtime. */
  followUpSemantics?: 'queue_while_busy' | 'new_turn';
  /** Whether the runtime can steer/interrupt an in-flight turn. */
  supportsSteerWhileBusy?: boolean;
  supportsSteer: boolean;
  supportsModelSwitch: boolean;
  supportsThinkingLevel: boolean;
  /** Native Command Code effort support; generic runtimes omit this. */
  supportsEffort?: boolean;
  /** Full discovered Command Code model projection; execution status is per model. */
  modelCatalogue?: Array<{
    id: string;
  }>;
  effortCapabilities?: Record<string, {
    supportsEffort: boolean;
    effortLevels: string[];
    defaultEffort?: string;
  }>;
  supportsPinning: boolean;
  supportsReplayHistory: boolean;
  supportsApprovals: boolean;
  supportsHeartbeat: boolean;
  /** Whether the runtime can ask the operator interactive questions mid-turn. */
  supportsInteractiveQuestions?: boolean;
  /** Whether the runtime can accept structured answers/annotations to interactive questions. */
  supportsStructuredQuestionResponse?: boolean;
  /** Whether the runtime exposes the goal function through the Internal API (contract 1.27.0). */
  supportsGoal?: boolean;
  /** Goal control actions available for this runtime; empty when `supportsGoal` is false. */
  goalControls?: string[];
}

export interface CapabilitiesResponse {
  status: 'ok' | 'degraded';
  contract: InternalApiContractInfo;
  features: {
    retentionLeases: true;
    durableRetention: true;
    residentRetention: true;
    executionAdmission: true;
    runLivenessEvidence: true;
    sessionRecoveryEvidence: true;
    supportsEventPayloadBudget: true;
    capacityEndpoint: '/api/v1/capacity';
    /** Contract 1.34.0: child-orchestration surfacing (cards + events) is available. */
    childSurfacing: true;
    /** Contract 1.34.0: the normalized event types the surfacing emits. */
    childSurfacingEvents: readonly string[];
    /** Contract 1.34.0: request header that links an Internal-API call to the calling parent session. */
    childParentHeader: 'X-Parent-Session';
    /** Additive opaque-generation CAS fields for watch register/delete. */
    watchGenerationPreconditions: {
      generationField: 'generation';
      registerField: 'expectedGeneration';
      deleteBodyField: 'expectedGeneration';
    };
    piProviderPolicy: {
      blockedProviders: string[];
    };
    /** Contract 1.46.0: Claude backends allowed for Internal API agent execution (SDK only). */
    claudeBackendPolicy: {
      allowedBackends: ['sdk-subscription'];
    };
    /** Contract 1.47.0 (C1): session identity exported to per-session runtime subprocess environments. */
    sessionEnvIdentity: {
      variables: {
        sessionId: 'PI_WEB_UI_SESSION_ID';
        origin: 'PI_WEB_UI_SESSION_ORIGIN';
        parentSessionId: 'PI_WEB_UI_PARENT_SESSION_ID';
      };
      /** Runtimes whose subprocesses receive the variables (Pi keeps PI_SESSION_ID in-process). */
      runtimes: Array<'claude' | 'antigravity' | 'commandcode'>;
    };
    /** Contract 1.47.0 (C2): bounded final assistant text on run receipts. */
    runReceiptFinalText: { field: 'finalText'; truncatedField: 'finalTextTruncated'; maxChars: number };
    /** Contract 1.58.0 (C3a): child completion block schema, capture fields and per-session surface. */
    runCompletionBlock: {
      schema: typeof COMPLETION_SCHEMA_NAME;
      fenceInfo: typeof COMPLETION_FENCE_INFO;
      receiptFields: { block: 'completion'; error: 'completionError' };
      sessionSurfaceField: 'latestCompletion';
      maxBlockChars: number;
      parseWindowChars: number;
    };
    /** Contract 1.47.0 (C3): server-side `deadline` watch condition. */
    watchDeadlineCondition: { conditionType: 'deadline'; field: 'afterSeconds'; minSeconds: number; maxSeconds: number };
    /** Contract 1.47.0 (C4): `fireIfSettled` watch registration option. */
    watchFireIfSettled: { registerField: 'fireIfSettled'; eventTypes: string[] };
    /** Contract 1.47.0 (Amendment 1): per-session Agent OS capture opt-in on create. */
    sessionAgentOsCapture: {
      createField: 'agentOsCapture';
      values: Array<'enabled' | 'disabled'>;
      env: 'PI_WEB_UI_AGENT_OS_CAPTURE';
    };
    /** Contract 1.63.0 (step 1i.2 B): an explicitly native parent may be named on
     *  create/batch/adopt — body `parentSessionId` + `parentKind: "native"` links
     *  the child to an opaque native session id, persisted and surfaced as
     *  parentSource "declared" (no registry resolution, no fan-out). */
    nativeParentLinkage: {
      parentKind: 'native';
      parentSource: 'declared';
      surfaces: string[];
    };
    /** Contract 1.64.0 (census Q1): the runtime-native session id (the id the
     *  runtime's own process/transcript runs under) is surfaced additively as
     *  `nativeSessionId` on the sessions list and session detail, recorded the
     *  moment the runtime reports it (Claude: CLI session id mid-turn;
     *  Antigravity: conversation id at init). Absent before the first
     *  confirmed turn. */
    nativeSessionIds: {
      field: 'nativeSessionId';
      surfaces: string[];
      runtimes: string[];
      registryFields: string[];
    };
    /** Contract 1.65.0 (command-centre step 1k): the session class, recorded
     *  once at creation. Only "validation" is storable; "child" is derived
     *  from parentSessionId by readers; absent = not validation. */
    sessionClass: {
      field: 'sessionClass';
      values: string[];
      createSurfaces: string[];
      echoSurfaces: string[];
      derivation: string;
      immutable: boolean;
    };
    /** Contract 1.65.0 (command-centre step 1k): archive lifecycle over the
     *  shared web-UI preferences store (prefs-lock + LWW); pinned and
     *  live-turn sessions refuse archive with documented 409 codes. */
    sessionArchive: {
      endpoints: string[];
      guards: { pinned: string; liveTurn: string };
      idempotent: boolean;
      body: { updatedAt: string };
    };
    /** Contract 1.66.0 (CHANNEL.md §7): tappable notification actions with a
     *  server-registered handler — 1–3 buttons, owner-only taps, first tap
     *  wins. The names of the registered handlers are advertised so callers
     *  can send a valid `actionHandler`. */
    notificationActions: {
      maxActions: number;
      actionIdMaxLength: number;
      actionLabelMaxLength: number;
      actionRefMaxLength: number;
      handlerTimeoutMs: number;
      handlers: string[];
    };
  };
  runtimes: {
    pi: RuntimeCapabilities;
    claude: RuntimeCapabilities;
    opencode: RuntimeCapabilities;
    antigravity: RuntimeCapabilities;
    /** Internal-API-only runtime; older clients may ignore the additive key. */
    commandcode: RuntimeCapabilities;
    /** Devin over ACP (DEVIN_ENABLED); always emitted (available:false when gated). */
    devin: RuntimeCapabilities;
  };
  /** Claude provider profiles, non-secret fields only. `claudeModel` added in 1.25.0 so the documented profile-selection predicate is satisfiable from this surface too. */
  claudeProfiles?: Array<{
    id: string;
    label: string;
    backend?: 'sdk-subscription' | 'cli-direct' | 'channel';
    launcherType?: string;
    /** Underlying model alias (sonnet/opus/haiku); same value as `claudeModel`. */
    model?: string;
    claudeModel?: string;
    provider?: string;
    enabled?: boolean;
  }>;
}

export interface RuntimeHealthEntry {
  enabled: boolean;
  available: boolean;
  backend: RuntimeBackendMode;
  /** Runtime-specific readiness detail; additive and bounded. */
  detailStatus?: string;
  version?: string;
  missingModels?: string[];
  checkStatus: 'ok' | 'unavailable' | 'error' | 'disabled';
  checkedAt: string;
  checkDurationMs: number;
  lastFailure?: { at: string; message: string };
}

export interface HealthResponse {
  status: 'ok' | 'degraded';
  contract: InternalApiContractInfo;
  runtimes: {
    pi: 'available' | 'unavailable';
    claude: 'available' | 'unavailable';
    opencode: 'available' | 'unavailable';
    antigravity: 'available' | 'unavailable';
    commandcode?: 'available' | 'unavailable';
  };
  /** Additive detailed runtime health; legacy `runtimes` remains for 1.8 clients. */
  runtimeHealth: Record<Exclude<SessionRuntime, 'commandcode'>, RuntimeHealthEntry>
    & Partial<Record<'commandcode', RuntimeHealthEntry>>;
  uptime: number;
  version?: string;
}

export interface ApiError {
  error: string;
  code: string;
  details?: string;
}

// ─── SSE Event Types (for verbosity=full and verbosity=tasks) ────────────────

/**
 * SSE event names used in the event stream.
 */
export const SSE_EVENT_TYPES = {
  AGENT_START: 'agent_start',
  AGENT_END: 'agent_end',
  TURN_START: 'turn_start',
  TURN_END: 'turn_end',
  MESSAGE_START: 'message_start',
  MESSAGE_UPDATE: 'message_update',
  MESSAGE_END: 'message_end',
  TOOL_START: 'tool_execution_start',
  TOOL_UPDATE: 'tool_execution_update',
  TOOL_END: 'tool_execution_end',
  TASK_STATUS: 'task_status',
  ERROR: 'error',
  COMPLETE: 'complete',
  /** Contract 1.27.0: canonical goal projection snapshot (goal function). */
  GOAL_STATE: 'goal_state',
  /** Contract 1.27.0: terminal goal transition (achieved|failed|cleared) — the watchable goal event. */
  GOAL_END: 'goal_end',
  /** Contract 1.33.0: dispatch re-applied a stored model binding (rehydration drift guard). */
  MODEL_REBOUND: 'model_rebound',
  /** Contract 1.34.0: background-subagent launch/settlement state on the parent session. */
  BACKGROUND_CHILD_STATE: 'background_child_state',
  /** Contract 1.34.0: an Internal-API child session was created and linked to a parent. */
  CHILD_DISPATCHED: 'child_dispatched',
  /** Contract 1.34.0: a linked child session reached a terminal turn state. */
  CHILD_TURN_ENDED: 'child_turn_ended',
  /** Contract 1.34.0: a durable watch was registered on a session (source-session linkage). */
  WATCH_REGISTERED: 'watch_registered',
  /** Contract 1.34.0: a durable watch fired and its wake was dispatched. */
  WATCH_FIRED: 'watch_fired',
  /** Contract 1.48.0 (B3a): the streaming tool-argument budget aborted the run. */
  TOOL_ARGS_BUDGET_EXCEEDED: 'tool_args_budget_exceeded',
  /** Contract 1.50.0 (B3b): a per-run output-token or streamed-byte budget aborted the run. */
  RUN_BUDGET_EXCEEDED: 'run_budget_exceeded',
} as const;

export interface SSETaskStatusEvent {
  type: 'task_status';
  toolName: string;
  summary: string;
}

// ─── Internal event observation ──────────────────────────────────────────────

export type InternalApiEventObserver = (event: NormalizedEvent) => void;

// ─── Watch (long-horizon validation) ─────────────────────────────────────────

/**
 * A watch is a durable, server-side standing observer on a session. It
 * evaluates declarative conditions against the normalized event stream and
 * records every match to a disk-backed ledger that survives the observer
 * disconnecting, the session going idle, and even a server restart.
 *
 * The point is to decouple *observation* from the *observer's liveness*: a
 * headless validator can register a watch, walk away for an hour, then poll
 * `GET /sessions/:id/watch` to learn what happened while it was gone — without
 * holding an SSE connection open the whole time.
 *
 * Conditions are intentionally generic / runtime-neutral. They match against
 * the common `NormalizedEvent` shape that every runtime already emits, so a
 * watch never needs per-runtime code.
 */
export type WatchConditionType = 'event_type' | 'tool' | 'text' | 'deadline';

export interface WatchConditionSpec {
  /** Stable id for this condition. Auto-generated (`c0`, `c1`, …) if omitted. */
  id?: string;
  /** Which kind of predicate this is. */
  type: WatchConditionType;

  // type: 'event_type'
  /** The `NormalizedEvent.type` to match, e.g. `agent_end`, `session_compaction`. */
  eventType?: string;
  /** Optional shallow equality check on the event's `data` object. */
  dataMatch?: Record<string, string | number | boolean>;

  // type: 'tool'
  /** Tool name to match, e.g. `Bash`, `Read`. */
  toolName?: string;
  /** Which tool phase to match. Defaults to `start`. */
  phase?: 'start' | 'end';
  /** Optional substring that must appear in the stringified tool args/result. */
  argIncludes?: string;

  // type: 'text'
  /** Substring to find in the text. */
  contains?: string;
  /** JS regular-expression source tested against the text. */
  pattern?: string;
  /** Flags for `pattern`. Defaults to `i`. */
  patternFlags?: string;
  /** Which text to scan: assistant output only (default), or any text the event carries. */
  source?: 'assistant' | 'any';

  // type: 'deadline' (contract 1.47.0)
  /**
   * Server-side timer: fire exactly once this many seconds after registration
   * (integer 1..86400). Recorded as a normal firing with `eventType:
   * "deadline"`. The due time is persisted, so the deadline survives a server
   * restart (an overdue deadline fires on boot, marked `reconciled: true`).
   * `once: false` is rejected for this type.
   */
  afterSeconds?: number;

  /**
   * Fire only on the first match (default `true`). When `false`, every match
   * is appended to the ledger (capped to avoid unbounded growth).
   */
  once?: boolean;
}

export interface WatchConditionState {
  id: string;
  type: WatchConditionType;
  /** The resolved spec, echoed back so the caller can confirm defaults. */
  spec: WatchConditionSpec;
  fired: boolean;
  fireCount: number;
  firstFiredAt?: number;
  lastFiredAt?: number;
  /** Contract 1.47.0: `deadline` conditions only — the persisted due instant (epoch ms). */
  dueAt?: number;
}

export interface WatchFiring {
  conditionId: string;
  firedAt: number;
  /** The `NormalizedEvent.type` that triggered the match. */
  eventType: string;
  /** Short human-readable evidence (truncated to ~200 chars). */
  evidence: string;
  /**
   * Contract 1.47.0: present (`true`) only on firings recorded from state
   * rather than a live event — `fireIfSettled` registration firings, and
   * `deadline` firings delivered late because the server was down at due time.
   */
  reconciled?: boolean;
}

/** Contract 1.47.0: outcome of the `fireIfSettled` registration check (echoed only when requested). */
export interface WatchFireIfSettledResult {
  requested: true;
  /** Subject idle AND its most recent run terminal at registration. */
  settled: boolean;
  /** Why the subject was not considered settled (`busy`, `no_runs`, `last_run_not_terminal`, `settlement_unavailable`, …). */
  reason?: string;
  lastRunId?: string;
  lastRunStatus?: string;
  /** Completion-type conditions that recorded an immediate reconciled firing. */
  firedConditionIds: string[];
  /** Completion-type conditions skipped because their `dataMatch` cannot be verified from state. */
  skippedConditionIds?: string[];
}

export interface WatchSnapshot {
  /** Last observed session status (event-derived: agent_start → running, agent_end → idle). */
  status: 'idle' | 'running';
  /** Total normalized events seen by this watch. */
  eventCount: number;
  /** Number of `tool_execution_start` events seen. */
  toolCallCount: number;
  /** Whether at least one turn has completed (an `agent_end` was seen). */
  sawAgentEnd: boolean;
  lastEventType?: string;
  lastEventAt?: number;
}

export type WatchStatus = 'active' | 'detached' | 'done' | 'closed';

/**
 * Opt-in action executed when a watch condition fires. This is the
 * runtime-agnostic "wake": the watch stays an observer, and the action
 * dispatches a prompt to a *different* session (typically an idle parent
 * orchestrating the watched child). The analogue of the Pi subagent
 * extension's `sendUserMessage(..., { deliverAs: 'followUp', triggerTurn: true })`,
 * but cross-session and cross-runtime.
 */
export interface WatchOnFireAction {
  /** Only `prompt` is supported today. */
  type: 'prompt';
  /** Session to wake. Must differ from the watched session. */
  targetSessionId: string;
  /**
   * Message template for the wake prompt. Placeholders: `{{conditionId}}`,
   * `{{eventType}}`, `{{sessionId}}` (watched session), `{{firedAt}}`, and
   * `{{evidence}}` (only interpolated when `includeEvidence` is true).
   */
  message: string;
  /** Dispatch mode. `follow_up` (default) queues on a busy Pi target; `steer` joins a steer-capable active turn; idle non-prompt modes promote to `prompt`. */
  mode?: 'prompt' | 'follow_up' | 'steer';
  /** Max budget-consuming wake outcomes over the watch's life (default 1, 1-10). Transient failures and suppressed attempts do not consume it. */
  maxWakeups?: number;
  /** Minimum seconds between wake dispatch attempts (default 60, 0-3600). */
  cooldownSeconds?: number;
  /** Pin the target so idle eviction cannot kill it before the wake (default true, claim `watch-target:<watchId>`). */
  pinTarget?: boolean;
  /** Interpolate `{{evidence}}` from the firing into the message (default false; evidence is child-controlled text). */
  includeEvidence?: boolean;
}

export type WatchWakeAttemptStatus = 'pending' | 'dispatched' | 'failed' | 'suppressed';
export type WatchWakeDeliveryKind = 'turn' | 'steer' | 'deferred-follow-up';

/** Durable audit record of one wake attempt, stored in the watch ledger. */
export interface WatchWakeAttempt {
  attemptedAt: number;
  targetSessionId: string;
  status: WatchWakeAttemptStatus;
  /** Condition whose firing triggered this attempt. */
  conditionId?: string;
  /** Run receipt id when a new turn or deferred follow-up was accepted; steer joins the host run and has none. */
  runId?: string;
  /** Honest delivery path: a new turn, in-flight steer, or queued follow-up. */
  deliveryKind?: WatchWakeDeliveryKind;
  /** Error code when `failed` (e.g. `SESSION_BUSY`, `WAKE_DISPATCH_UNAVAILABLE`). */
  errorCode?: string;
  /** Suppression reason: `max_wakeups_reached`, `cooldown`, `steer_pending`, or (1.51.0) `coalesced_restart_reconciliation`. */
  reason?: string;
}

export interface RegisterWatchRequest {
  /** Conditions to evaluate. Must be non-empty. */
  conditions: WatchConditionSpec[];
  /**
   * Additive generation precondition. Omitted preserves legacy replacement;
   * null creates only when absent; a string replaces only that generation.
   */
  expectedGeneration?: string | null;
  /**
   * Pin the subject session so idle/timeout eviction can't kill it while the
   * watch is running and the validator is asleep. Defaults to `true`.
   */
  pin?: boolean;
  /** Optional human-readable label for the watch. */
  label?: string;
  /**
   * Optional wake action executed when a condition fires. Opt-in: without
   * this the watch remains a pure observer.
   */
  onFire?: WatchOnFireAction;
  /**
   * Contract 1.47.0 (default `false`): when the subject is idle and its most
   * recent run is terminal at registration, every completion-type condition
   * (`event_type` `agent_end` / `goal_end`, without `dataMatch`) records one
   * immediate firing marked `reconciled: true`.
   */
  fireIfSettled?: boolean;
}

export interface WatchResponse {
  watchId: string;
  /** Opaque identity that changes on each accepted registration/replacement. */
  generation: string;
  sessionId: string;
  runtime: SessionRuntime;
  label?: string;
  /**
   * `active` — live broker subscription attached.
   * `detached` — ledger restored from disk but no live subscription (e.g. after
   *   a server restart, or the session no longer exists). Past firings are still
   *   readable; new ones won't be recorded until re-registered.
   * `done` — every one-shot condition fired and no wake work remains; ledger is readable and owned claims are released.
   * `closed` — explicitly torn down.
   */
  status: WatchStatus;
  /** Contract 1.34.0 surfacing: the arming (parent) session, when known. */
  sourceSessionId?: string;
  /** Contract 1.34.0 surfacing: broker key for the arming session. */
  sourceBrokerKey?: string;
  /** Register response only: true when this registration replaced an existing watch. */
  replaced?: boolean;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
  conditions: WatchConditionState[];
  /** Append-only ledger of every condition match recorded. */
  firings: WatchFiring[];
  /** `firings.length` — lets a poller compute the next `sinceIndex`. */
  firingCount: number;
  /** Ids of conditions that have not yet fired. */
  pendingConditionIds: string[];
  /** True once every condition has fired at least once. */
  allFired: boolean;
  /** Echoed wake action when one was registered. */
  onFire?: WatchOnFireAction;
  /** Durable audit of every wake attempt (dispatched, failed, suppressed). */
  wakeAttempts: WatchWakeAttempt[];
  snapshot: WatchSnapshot;
  /** Register response only, and only when `fireIfSettled: true` was requested (contract 1.47.0). */
  fireIfSettled?: WatchFireIfSettledResult;
}

export interface DeleteWatchRequest {
  /** Omitted preserves legacy delete; a string deletes only that generation. */
  expectedGeneration?: string;
}

export interface DeleteWatchResponse {
  success: boolean;
  watchId?: string;
  /** Actual deleted generation, present on successful deletion. */
  generation?: string;
}

/** One watch's new firings inside a /watches/wait response. */
export interface WatchWaitEntry {
  watchId: string;
  sessionId: string;
  runtime: SessionRuntime;
  /** Firings recorded after the caller's cursor index (new ones only). */
  firings: WatchFiring[];
  /** Absolute ledger total — the value to resume from via nextCursor. */
  firingCount: number;
}

/** Round-2 §3 (contract 1.26.0): long-poll result for GET /api/v1/watches/wait. */
export interface WatchesWaitResponse {
  fired: true;
  waitedMs: number;
  watches: WatchWaitEntry[];
  /** Opaque resumable cursor; pass back as ?cursor= to receive only new firings. */
  nextCursor: string;
}
