/**
 * Internal API: Session Routes
 *
 * Handles session CRUD, prompt execution, control operations, replay access,
 * and approval responses for all three runtimes.
 */

import type { IncomingMessage, ServerResponse } from 'http';
import { PassThrough, Writable } from 'stream';
import type { NormalizedEvent, SdkType } from '@pi-web-ui/shared';
import { SSE_EVENT_TYPES } from '../types.js';
import { projectDefaultViewFromEvents, renderScreenViewMarkdown } from '@pi-web-ui/shared';
import { detectPromptInjection } from '../../security/prompt-injection.js';
import type { ClaudeService } from '../../claude/claude-service.js';
import type { OpenCodeService } from '../../opencode/opencode-service.js';
import { AgyProviderTurnError, type AntigravityService } from '../../antigravity/antigravity-service.js';
import type { MultiSessionManager } from '../../pi/multi-session-manager.js';
import type { SessionRegistryManager } from '../../session-registry.js';
import type { RegistryEntry } from '../../session-registry.js';
import type { PiService } from '../../pi/pi-service.js';
import { CommandCodeRuntimeError, type CommandCodeService } from '../../command-code/command-code-service.js';
import { commandCodeEventsToScreenEvents } from '../../command-code/command-code-event-adapter.js';
import type { DevinService } from '../../devin/devin-service.js';
import { DevinProviderTurnError } from '../../devin/devin-service.js';
import { resolveDevinCreateModel, type DevinModelEntry } from '../../devin/devin-models.js';
import type { CommandCodeInternalSessionRecord } from '../../command-code/command-code-session-store.js';
import type {
  CreateSessionRequest,
  SendPromptRequest,
  CreateSessionResponse,
  SessionInfo,
  SessionDetail,
  SessionHistoryResponse,
  SessionEvidenceResponse,
  SessionControlResponse,
  ApprovalResponseResult,
  ListSessionsResponse,
  PromptResponse,
  DuplicatePromptResponse,
  DetachedPromptResponse,
  RunReceipt,
  Verbosity,
  PromptMode,
  SessionRuntime,
  SessionControlRequest,
  ApprovalResponseRequest,
  TransferSessionRequest,
  TransferSessionResponse,
  BatchCreateRequest,
  BatchCreateEntry,
  BatchCreateResponse,
  BatchCreateResultItem,
  BatchPromptRequest,
  BatchPromptResponse,
  BatchPromptResultItem,
  AggregateUsageRequest,
  AggregateUsageResponse,
  PendingApprovalsResponse,
  WaitResponse,
  SessionEventsSnapshotResponse,
  TranscriptResponse,
  ScreenViewResponse,
  NativeSessionsResponse,
  RegisterWatchRequest,
  DeleteWatchRequest,
  Phase7PiShadowProfile,
  Phase7PiShadowReasonCode,
  AdoptSessionResponse,
  AdoptNativeSessionResponse,
} from '../types.js';
import { isThinkingLevel } from '../types.js';
import { composePiGoalCommand, evaluatePiGoalActionTransition, type GoalAction, type GoalTransitionOutcome, type SessionGoalControlRequest } from '../goal/goal-actions.js';
import { decidePiOwnershipAction, readPiLeaseRecord, readPiOwnershipStatus } from '../../pi/session-ownership-status.js';
import { readProjectPiGoalState } from '../goal/pi-goal.js';
import { getGoalIdStore, stampGoalEventData } from '../goal/goal-id.js';
import { createGoalStallMonitor, loadGoalStallConfig, type GoalStallMonitor } from '../goal/goal-stall.js';
import { createPiGoalEventBridge } from '../goal/goal-events.js';
import { createPiBackgroundChildBridge, readBackgroundTasksSnapshot } from '../background-children.js';
import { pickExplicitParentId, InFlightBashCorrelator, ChildLinkRegistry, buildChildDispatchedCard, brokerKeyFor, type ParentLink, type LinkageRegistry } from '../child-linkage.js';
import { createPeerParentResolver, type PeerParentResolution } from '../parent-resolver.js';
import { readClaudeGoalStatuses, projectClaudeGoal, composeClaudeGoalCommand, CLAUDE_GOAL_CONTINUATION_PROMPT, resolveClaudeTranscriptPath, resolveClaudeProjectsRoot } from '../goal/claude-goal.js';
import { loadClaudeGoalAutoContinueConfig, ClaudeGoalControlStore, GoalSweepReadCache, createClaudeGoalNudger } from '../goal/claude-auto-continue.js';
import { projectCommandCodeGoal } from '../goal/commandcode-goal.js';
import { AGY_GOAL_RESUME_PATCH, AntigravityGoalControlStore, buildAgyGoalContinuationPrompt, buildAgyGoalStartPrompt, createAgyGoalSweeper, loadAgyGoalAutoContinueConfig, parseAgyGoalCommand, projectAgyGoal, type AgyGoalCommand } from '../goal/antigravity-goal.js';
import { DevinGoalControlStore, buildDevinGoalContinuationPrompt, buildDevinGoalStartPrompt, createDevinGoalSweeper, loadDevinGoalAutoContinueConfig, parseDevinGoalCommand, projectDevinGoal, type DevinGoalCommand } from '../goal/devin-goal.js';
import { buildGoalBrowserMessages } from '../goal/browser-bridge.js';
import type { SessionGoalProjection } from '../goal/types.js';
import { InternalApiEventBroker } from '../event-broker.js';
import { SessionCompletionRegistry } from '../completion/session-completion-registry.js';
import { SessionCompletionTap } from '../completion/session-completion-tap.js';
import { WatchGenerationMismatchError, WatchManager, WatchValidationError, type RestartInterruptedBusySession, type RestartInterruptedRun, type WatchWakeDispatchInput, type WatchWakeDispatchResult } from '../watch/watch-manager.js';
import { PinExpiryManager, type ApplyPinResult } from '../pin-expiry-manager.js';
import {
  IdempotencyKeyValidationError,
  RunReceiptManager,
} from '../run-receipts/run-receipt-manager.js';
import { RunReceiptStore } from '../run-receipts/run-receipt-store.js';
import { DeletedSessionCessation } from '../run-receipts/deletion-cessation.js';
import { isPiSessionQuiescent } from '../runtime-quiescence.js';
import { resolveExecutionInstanceId } from '../execution-instance.js';
import { classifyPhase7PiShadow } from '../phase7-pi-shadow.js';
// Contract 1.48.0 (B3a): the Pi runtime's streaming tool-argument budget.
import { PiToolArgsBudgetExceededError, TOOL_ARGS_BUDGET_EXCEEDED_EVENT } from '../../pi/tool-args-budget.js';
import { PiRunBudgetExceededError, RUN_BUDGET_EXCEEDED_EVENT } from '../../pi/run-budget.js';
import {
  createEventCollector,
  collectAnswerEvent,
  writeTaskEvent,
  writeFullEvent,
} from '../event-filter.js';
import { createSSEStream } from '../sse-stream.js';
import { ErrorCode, enrichedErrorBody, providerErrorCodeFor } from '../error-codes.js';
import { formatPreflightProblem, preflightSpecSchema, resolveEffectiveCreateCwd, runDispatchPreflight, runtimeChildPathEnv } from '../dispatch-preflight.js';
import { DEFAULT_DRAIN_RETRY_AFTER_SECONDS } from '../drain-controller.js';
import { readBoundedJsonBody as readJsonBody, RequestBodyTooLargeError } from '../request-body.js';
import {
  createSessionBodySchema,
  batchCreateBodySchema,
  batchPromptBodySchema,
  mapWithConcurrency,
  BATCH_CONCURRENCY_LIMIT,
  sessionControlBodySchema,
  adoptSessionBodySchema,
  adoptNativeBodySchema,
  sessionArchiveBodySchema,
  resolveCreateSessionClass,
  nativeParentIdSchema,
} from '../session-validation.js';
import { withCorrelation, newRequestId, getCorrelationContext } from '../../logging/correlation.js';
import { TransferService } from '../../session-transfer/transfer-service.js';
import {
  extractPiTranscript,
  extractClaudeTranscript,
  extractOpenCodeTranscript,
  piSessionToReplayEvents,
  replayEventsToVisibleItems,
} from '../../session-transfer/index.js';
import type { VisibleTranscript } from '../../session-transfer/types.js';
import { stat, readdir, unlink, rm } from 'fs/promises';

import path from 'path';
import os from 'os';
import { config } from '../../config.js';
import { createLogger, type LogRecord } from '../../logging/logger.js';
import { getRecentLogs } from '../diagnostics-buffer.js';
import { readPreferences, buildRegistryResolver, addArchivedKey, removeArchivedKey, PREFS_FILE } from '../../routes/preferences.js';
import { toV2Key } from '../../routes/session-meta.js';
import {
  NATIVE_RUNTIMES,
  scanNativeSessions,
  resolveNativeSessionArtifact,
  type NativeRuntime,
} from '../native-sessions.js';
import { AdmissionCapacityError, AdmissionController, admissionRefusalFields, admissionRefusalHttpStatus } from '../admission-controller.js';
import { BoundedControlLane, ControlLaneFullError } from '../control-lane.js';
import { SessionDisposalRegistry } from '../session-disposal.js';
import { archiveSessionPathBeforeDelete } from '../../session-archive.js';
import { RuntimeOpError } from './batch-helpers.js';
import {
  assertPiModelAllowed,
  assertResolvedPiModelAllowed,
  blockedPiProvider,
  PiProviderNotAllowedError,
} from '../pi-provider-policy.js';
import { ClaudeBackendNotAllowedError } from '../../claude/claude-backend-policy.js';
import { ClaudeModelNotRecognisedError } from '../../claude/claude-models.js';

const logger = createLogger('InternalAPI');

const EVIDENCE_DEFAULT_LIMIT = 10;
const EVIDENCE_MAX_LIMIT = 50;
const EVIDENCE_DEFAULT_MAX_BYTES = 4_900;
const EVIDENCE_EXPANSIONS = new Set(['diagnostics', 'transcript', 'screen', 'runs']);

function parseEvidenceExpansions(raw: string | null): Set<string> {
  if (!raw) return new Set();
  return new Set(raw.split(',').map((value) => value.trim()).filter((value) => EVIDENCE_EXPANSIONS.has(value)));
}

function parseEvidenceLimit(raw: string | null): number {
  const parsed = raw === null ? EVIDENCE_DEFAULT_LIMIT : Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return EVIDENCE_DEFAULT_LIMIT;
  return Math.min(EVIDENCE_MAX_LIMIT, Math.max(1, Math.floor(parsed)));
}

class TurnStalledError extends Error {
  constructor() {
    super('Accepted run stalled before a terminal runtime event');
    this.name = 'TurnStalledError';
  }
}

/**
 * Lane A (W1): a Devin follow-up lost the race with turn completion.
 *
 * The item provably never entered the queue (the service decided the session
 * was no longer running), so this is a KNOWN undelivered case — not an unknown
 * one. It is typed so the receipt can say `never_dispatched` and the notice can
 * safely advise a re-dispatch, instead of the previous bare "resend as a plain
 * prompt" runtime error that told the caller nothing about delivery.
 */
class DevinFollowUpRaceError extends Error {
  constructor() {
    super('The session stopped running a turn before the follow-up could be queued; the message was not delivered');
    this.name = 'DevinFollowUpRaceError';
  }
}

/**
 * Correction 05 §2: the queued item's awaited dispatch barrier refused to let the
 * prompt through, because the receipt it stamped was terminal or missing. The
 * runtime side effect for this item did NOT happen.
 */
class DevinDispatchStampError extends Error {
  constructor(
    public readonly itemId: string,
    public readonly cause: Error,
  ) {
    super(`Queued follow-up ${itemId} was not dispatched: ${cause.message}`);
    this.name = 'DevinDispatchStampError';
  }
}

/**
 * C2 (contract 1.57.0): the run's receipt reached a terminal state but the
 * runtime adapter never handed the synchronous dispatch chain back within the
 * post-terminal settle window — the R2 input shape (a terminal receipt with
 * no HTTP response). The response is written from the receipt's outcome
 * instead of tracking a transport that would hang.
 */
class RunTransportLostError extends Error {
  readonly receiptStatus: string;
  readonly receiptErrorCode?: string;
  constructor(receiptStatus: string, receiptErrorCode?: string) {
    super(
      `Run receipt terminalised (${receiptStatus}${receiptErrorCode ? ` ${receiptErrorCode}` : ''}) but the runtime never handed the dispatch chain back; responding from the receipt`,
    );
    this.name = 'RunTransportLostError';
    this.receiptStatus = receiptStatus;
    this.receiptErrorCode = receiptErrorCode;
  }
}

/**
 * Contract 1.45.0 (silent no-op plan Phase 1): the runtime accepted the prompt
 * but no turn ever started — the classic extension input-hook swallow (the
 * 23 Sep incident: a fenced auto-compact-75 returned {action:'handled'} and
 * the run waited 15 minutes for a watchdog instead of failing in seconds).
 */
class PromptNotExecutedError extends Error {
  constructor(detail?: string) {
    super(
      detail
        ? `Prompt accepted but no turn started (input likely swallowed by a runtime extension): ${detail}`
        : 'Prompt accepted but no turn started (input likely swallowed by a runtime extension)',
    );
    this.name = 'PromptNotExecutedError';
  }
}

/**
 * Contract 1.45.0 (silent no-op plan Phase 2): the composed /goal command ran
 * but the requested transition did not happen (the extension refused mutation
 * or answered without changing state). Previously this returned `200
 * accepted` for an action that did not happen; failing the receipt loudly is
 * a deliberate behaviour change recorded in the contract changelog.
 */
class GoalActionNotAppliedError extends Error {
  readonly observedGoal: SessionGoalProjection;
  readonly extensionWarnings: string[];
  constructor(action: string, reason: string, observedGoal: SessionGoalProjection, extensionWarnings: string[]) {
    super(`Goal action '${action}' did not apply (${reason})${extensionWarnings.length > 0 ? `; extension reported: ${extensionWarnings.join(' | ')}` : ''}`);
    this.name = 'GoalActionNotAppliedError';
    this.observedGoal = observedGoal;
    this.extensionWarnings = extensionWarnings;
  }
}

/** Bounded grace for a late agent_start before declaring PROMPT_NOT_EXECUTED. */
const PROMPT_NOT_EXECUTED_DEFAULT_GRACE_MS = 2000;

function promptExecutionGraceMs(): number {
  const raw = process.env.PI_PROMPT_EXECUTION_GRACE_MS;
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : PROMPT_NOT_EXECUTED_DEFAULT_GRACE_MS;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type ExecutionOwnership = 'owner' | 'joined';

/** Operator execution-policy refusals (both answer 403 with their own code). */
type ExecutionPolicyError = PiProviderNotAllowedError | ClaudeBackendNotAllowedError;

function isExecutionPolicyError(error: unknown): error is ExecutionPolicyError {
  return error instanceof PiProviderNotAllowedError || error instanceof ClaudeBackendNotAllowedError;
}

/**
 * Contract 1.33.0: the stored model binding could not be re-applied at dispatch
 * (unresolvable after eviction/rehydration). Fails the run loudly instead of
 * silently running on the runtime default.
 */
class PiModelBindingError extends Error {
  constructor(readonly intended: string, readonly served: string | undefined, cause?: unknown) {
    super(`Stored model binding '${intended}' could not be re-applied before dispatch (session serving '${served ?? 'runtime default'}'); refusing to run on an unintended model${cause instanceof Error ? `: ${cause.message}` : ''}`);
    this.name = 'PiModelBindingError';
  }
}

function isRuntimeAlreadyRunningError(error: Error): boolean {
  return /session is already running/i.test(error.message);
}

function runtimeErrorCode(error: Error, runtime: SessionRuntime): ErrorCode {
  // C2 correction 01: the post-terminal response fence has the same meaning on
  // every runtime — map it before the runtime-specific branches so the Command
  // Code path reports the computed code instead of the hard-coded RUNTIME_ERROR.
  if (error instanceof RunTransportLostError) return ErrorCode.RUN_TRANSPORT_LOST;
  if (runtime !== 'commandcode') {
    // Lane C (agy-post-turn): an Antigravity turn that failed because the
    // provider's quota is exhausted or the provider is temporarily unavailable
    // is named as such on the run receipt, instead of the generic RUNTIME_ERROR.
    if (error instanceof AgyProviderTurnError) return providerErrorCodeFor(error.errorClass);
    // Lane C (quota): a Devin turn refused for its exhausted free-model allowance
    // is named on the receipt too, so a parent stops instead of retrying a known
    // refusal. Same codes and event keys as the Antigravity lane; an unclassified
    // Devin failure keeps RUNTIME_ERROR below.
    if (error instanceof DevinProviderTurnError) return providerErrorCodeFor(error.errorClass);
    if (error instanceof PromptNotExecutedError) return ErrorCode.PROMPT_NOT_EXECUTED;
    if (error instanceof GoalActionNotAppliedError) return ErrorCode.GOAL_ACTION_NOT_APPLIED;
    // Contract 1.48.0 (B3a) + 1.50.0 (B3b): the streaming tool-argument and
    // per-run output-token/streamed-byte budgets abort the turn.
    if (error instanceof PiToolArgsBudgetExceededError || error instanceof PiRunBudgetExceededError) {
      return ErrorCode.RUN_BUDGET_EXCEEDED;
    }
    return error instanceof TurnStalledError ? ErrorCode.TURN_STALLED : ErrorCode.RUNTIME_ERROR;
  }
  if (error instanceof CommandCodeRuntimeError) {
    switch (error.code) {
      case 'auth_required': return ErrorCode.COMMANDCODE_AUTH_REQUIRED;
      case 'rate_limited': return ErrorCode.COMMANDCODE_RATE_LIMITED;
      case 'network_failure': return ErrorCode.COMMANDCODE_NETWORK_FAILURE;
      case 'provider_failure': return ErrorCode.COMMANDCODE_PROVIDER_FAILURE;
      case 'credits': return ErrorCode.COMMANDCODE_CREDITS;
      case 'max_turns': return ErrorCode.COMMANDCODE_MAX_TURNS;
      case 'no_response': return ErrorCode.COMMANDCODE_NO_RESPONSE;
      case 'protocol_error': return ErrorCode.COMMANDCODE_PROTOCOL_ERROR;
      case 'interrupted': return ErrorCode.RUNTIME_ERROR;
      case 'plan_ineligible': return ErrorCode.COMMANDCODE_PLAN_INELIGIBLE;
      case 'effort_unsupported': return ErrorCode.COMMANDCODE_EFFORT_UNSUPPORTED;
      default: return ErrorCode.RUNTIME_ERROR;
    }
  }
  return ErrorCode.RUNTIME_ERROR;
}

function compactEvidenceText(value: string, knownPrompt?: string, maxLength = 320): string {
  let result = value;
  if (knownPrompt && knownPrompt.length > 0) {
    result = result.split(knownPrompt).join('[PROMPT_REDACTED]');
  }
  return result.length > maxLength ? `${result.slice(0, maxLength)}…` : result;
}

const PHASE7_SHADOW_PROFILES = new Set<Phase7PiShadowProfile>(['standard', 'heavy', 'long-horizon']);
const PHASE7_SHADOW_REASON_CODES = new Set<Phase7PiShadowReasonCode>([
  'default_standard',
  'message_tool_signal',
  'message_fork_or_memory_signal',
  'prompt_size_threshold',
  'tool_event_threshold',
  'turn_duration_threshold',
]);

function compactPhase7DiagnosticFields(
  record: LogRecord,
): Partial<SessionEvidenceResponse['diagnostics']['records'][number]> {
  const fields: Partial<SessionEvidenceResponse['diagnostics']['records'][number]> = {};
  if (record.phase7PolicyVersion === 'phase7-pi-shadow/v1') fields.phase7PolicyVersion = record.phase7PolicyVersion;
  if (typeof record.phase7Profile === 'string' && PHASE7_SHADOW_PROFILES.has(record.phase7Profile as Phase7PiShadowProfile)) {
    fields.phase7Profile = record.phase7Profile as Phase7PiShadowProfile;
  }
  if (
    Array.isArray(record.phase7ReasonCodes)
    && record.phase7ReasonCodes.length > 0
    && record.phase7ReasonCodes.length <= 8
    && record.phase7ReasonCodes.every((reason): reason is Phase7PiShadowReasonCode => (
      typeof reason === 'string' && PHASE7_SHADOW_REASON_CODES.has(reason as Phase7PiShadowReasonCode)
    ))
  ) {
    fields.phase7ReasonCodes = [...record.phase7ReasonCodes];
  }
  if (record.phase7Affinity === 'session') fields.phase7Affinity = record.phase7Affinity;
  if (typeof record.phase7AffinitySessionId === 'string' && record.phase7AffinitySessionId.length > 0) {
    fields.phase7AffinitySessionId = compactEvidenceText(record.phase7AffinitySessionId, undefined, 128);
  }
  if (record.phase7ResourceIdentity === 'shared-service') fields.phase7ResourceIdentity = record.phase7ResourceIdentity;
  if (record.phase7ResourceBoundary === 'pi-control-process') fields.phase7ResourceBoundary = record.phase7ResourceBoundary;
  if (record.phase7SessionScoped === false) fields.phase7SessionScoped = false;
  const toolEventCount = record.phase7ToolEventCount;
  if (typeof toolEventCount === 'number' && Number.isSafeInteger(toolEventCount) && toolEventCount >= 0 && toolEventCount <= 10_000) {
    fields.phase7ToolEventCount = toolEventCount;
  }
  const durationMs = record.phase7DurationMs;
  if (typeof durationMs === 'number' && Number.isSafeInteger(durationMs) && durationMs >= 0 && durationMs <= 7 * 24 * 60 * 60 * 1000) {
    fields.phase7DurationMs = durationMs;
  }
  return fields;
}

function extractQuestionControlEvents(events: NormalizedEvent[]): NonNullable<SessionEvidenceResponse['control']>['askUserQuestions'] {
  const toolCallByRequest = new Map<string, string>();
  const result: NonNullable<SessionEvidenceResponse['control']>['askUserQuestions'] = [];
  const closeReasons = new Set(['answered', 'cancelled', 'timeout', 'aborted', 'disconnected', 'turn_end']);
  for (const event of events) {
    if (event.type !== 'ask_user_question_request' && event.type !== 'ask_user_question_closed') continue;
    const data = event.data as Record<string, unknown>;
    const requestId = typeof data.requestId === 'string' ? data.requestId : undefined;
    const explicitToolCallId = typeof data.toolCallId === 'string' ? data.toolCallId : undefined;
    if (!requestId) continue;
    if (explicitToolCallId) toolCallByRequest.set(requestId, explicitToolCallId);
    const toolCallId = explicitToolCallId ?? toolCallByRequest.get(requestId);
    if (!toolCallId) continue;
    if (event.type === 'ask_user_question_request') {
      result.push({
        type: 'request', requestId, toolCallId,
        ...(Array.isArray(data.questions) ? { questions: data.questions } : {}),
        timestamp: event.timestamp,
      });
    } else {
      const reason = typeof data.reason === 'string' && closeReasons.has(data.reason)
        ? data.reason as 'answered' | 'cancelled' | 'timeout' | 'aborted' | 'disconnected' | 'turn_end'
        : undefined;
      result.push({ type: 'closed', requestId, toolCallId, ...(reason ? { reason } : {}), timestamp: event.timestamp });
    }
  }
  return result;
}

function compactDiagnosticRecord(
  record: LogRecord,
  knownPrompt?: string,
  messageLimit = 320,
): SessionEvidenceResponse['diagnostics']['records'][number] {
  return {
    ts: record.ts,
    level: record.level,
    component: record.component,
    msg: compactEvidenceText(record.msg, knownPrompt, messageLimit),
    ...(record.requestId ? { requestId: record.requestId } : {}),
    ...(record.runId ? { runId: record.runId } : {}),
    ...(record.runtime ? { runtime: record.runtime } : {}),
    ...(record.executionInstanceId ? { executionInstanceId: record.executionInstanceId } : {}),
    ...compactPhase7DiagnosticFields(record),
    ...(record.error
      ? {
          error: {
            name: compactEvidenceText(record.error.name, knownPrompt, 120),
            message: compactEvidenceText(record.error.message, knownPrompt, messageLimit),
          },
        }
      : {}),
  };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\\"'\\\"'")}'`;
}

function logPhase7Shadow(runId: string, shadow: NonNullable<RunReceipt['phase7Shadow']>): void {
  logger.child({
    runId,
    sessionId: shadow.affinity.sessionId,
    phase7PolicyVersion: shadow.policyVersion,
    phase7Profile: shadow.profile,
    phase7ReasonCodes: shadow.reasonCodes,
    phase7Affinity: shadow.affinity.kind,
    phase7AffinitySessionId: shadow.affinity.sessionId,
    phase7ResourceIdentity: shadow.resourceIdentity.kind,
    phase7ResourceBoundary: shadow.resourceIdentity.boundary,
    phase7SessionScoped: shadow.resourceIdentity.sessionScoped,
    phase7ToolEventCount: shadow.evidence.toolEventCount,
    ...(shadow.evidence.durationMs !== undefined ? { phase7DurationMs: shadow.evidence.durationMs } : {}),
  }).info(`[Phase7Shadow] ${runId} profile=${shadow.profile}`);
}


export interface SessionRoutesDeps {
  claudeService: ClaudeService;
  opencodeService: OpenCodeService;
  antigravityService: AntigravityService;
  multiSessionManager: MultiSessionManager;
  sessionRegistry: SessionRegistryManager;
  piService: PiService;
  /** Internal API client ID prefix for Pi SDK sessions */
  internalClientId: string;
  /** Directory for durable watch ledgers (long-horizon validation). */
  watchDir: string;
  /** C2 (contract 1.57.0): post-terminal settle window (ms) bounding a synchronous
   *  dispatch's wait for its runtime after the receipt is terminal. Defaults to config. */
  postTerminalSettleMs?: number;
  /** Optional durable run-receipt manager. Direct route tests use an in-memory fallback. */
  runReceiptManager?: RunReceiptManager;
  /** C3a (contract 1.58.0): latest-completion-per-session registry. Defaults to a new instance; tests inject a known one. */
  sessionCompletionRegistry?: SessionCompletionRegistry;
  /** Directory for durable run receipts when no manager is injected. */
  runReceiptDir?: string;
  /** Idempotency replay window for a newly accepted run. */
  runReceiptIdempotencyTtlMs?: number;
  /** Correction 01 (Luna r1 finding 2): deletion-cessation tracker consulted by the quiescence wiring when a registry entry is missing. Optional: absent in some direct route tests (no gating). */
  deletedSessionCessation?: DeletedSessionCessation;
  /** Directory for the durable API-pin expiry ledger. Optional: when absent, pin
   * requests still pin in-memory but are not time-bounded/tracked (used by some unit tests). */
  pinDir?: string;
  /** Default API-pin lifetime (ms). Defaults to 24h. */
  pinDefaultTtlMs?: number;
  /** Hard maximum API-pin lifetime (ms). Defaults to 7d. */
  pinMaxTtlMs?: number;
  /** How often the pin-expiry sweep runs (ms). */
  pinExpiryIntervalMs?: number;
  /** I2 (contract 1.58.1): how often the queued-Pi-follow-up settle sweep runs
   * (ms). After a session settles idle with undelivered follow-up receipts,
   * the sweep terminalises receipts the runtime can no longer deliver (queue
   * entry gone, or the loaded agent itself unloaded). Defaults to 30s. */
  followUpSettleSweepIntervalMs?: number;
  /** Callback to notify WebSocket clients of new sessions */
  onSessionCreated?: (sessionId: string, sessionPath: string, runtime: string) => void;
  /** Directory for Pi session files. Defaults to config. */
  piSessionDir?: string;
  /** Directory for Claude session JSONL files. Defaults to config. */
  claudeSessionDir?: string;
  /** Claude transcript projects root (goal reader). Defaults to CLAUDE_CONFIG_DIR/projects or ~/.claude/projects. */
  claudeProjectsDir?: string;
  /** Directory for Antigravity session JSONL/log files. Defaults to config. */
  antigravitySessionDir?: string;
  /** Directory for Devin session files (goal-control records). Defaults to config. */
  devinSessionDir?: string;
  /** Web UI preferences file (archived flags for the list response). Defaults to config.webUiPrefsPath. */
  preferencesPath?: string;
  /** Native Command Code CLI home (~/.commandcode). Defaults to config. */
  commandCodeCliHomeDir?: string;
  /** Server-spawned Command Code native home. Defaults to config. */
  commandCodeNativeHomeDir?: string;
  /** OpenCode storage root (native direct-CLI sessions). Defaults to config. */
  opencodeStorageDir?: string;
  /** Antigravity native conversation databases directory. Defaults to config. */
  antigravityConversationsDir?: string;
  /** Antigravity desktop-app conversation databases directory (parallel root,
   *  see config.antigravityNativeDesktopConversationsDir). Defaults to config. */
  antigravityDesktopConversationsDir?: string;
  /** Shared process-local execution admission authority. */
  admissionController?: AdmissionController;
  /** Optional bounded control lane for P0/P1 handlers (defaults to a bounded instance). */
  controlLane?: BoundedControlLane;
  /** B2: separate bounded lane for session disposal (DELETE, abort), so a
   * saturated control lane cannot starve the operations that free memory. */
  disposalLane?: BoundedControlLane;
  /** Optional per-session disposal registry (defaults to a new instance). */
  disposal?: SessionDisposalRegistry;
  /** Contract 1.54.0 (C5): peer-credential caller resolution for always-on
   *  parent lineage. Defaults to createPeerParentResolver over sessionRegistry
   *  (real /proc + `ss`); route tests inject a stub. */
  peerParentResolver?: { resolve(req: IncomingMessage): Promise<PeerParentResolution | null> };
  /** Pi providers denied for Internal API agent execution. */
  blockedPiProviders?: readonly string[];
  /** Feature-gated server-local Command Code runtime. */
  commandCodeService?: CommandCodeService;
  /** Devin over ACP (DEVIN_ENABLED gate). */
  devinService?: DevinService;
  /** Native Devin sessions DB (<DEVIN_HOME>/.local/share/devin/cli/sessions.db). Defaults to config. */
  devinNativeSessionsDb?: string;
  /**
   * Contract 1.27.0 goal function: browser bridge. Goal events on the broker
   * are also surfaced to WebSocket clients as extension-UI-grammar messages so
   * the runtime-neutral goal surface renders for every runtime.
   */
  onBrowserMessage?: (message: Record<string, unknown>) => void;
  /** B4 (contract 1.51.0): Retry-After for a `draining` admission refusal. Defaults to 30 s. */
  drainRetryAfterSeconds?: number;
  /** B4: runs this boot recovered as restart-interrupted; their parents' watches fire at boot. */
  getRestartInterruptedRuns?: () => RestartInterruptedRun[] | Promise<RestartInterruptedRun[]>;
  /** B4.1: receipt-less busy sessions the drain announced as cut off; same boot firing. */
  getRestartInterruptedBusySessions?: () => RestartInterruptedBusySession[] | Promise<RestartInterruptedBusySession[]>;
}

export function createSessionRoutes(deps: SessionRoutesDeps) {
  const {
    claudeService,
    opencodeService,
    antigravityService,
    multiSessionManager,
    sessionRegistry,
    piService,
    internalClientId,
    onSessionCreated,
    onBrowserMessage,
  } = deps;
  const commandCodeService = deps.commandCodeService;
  const devinService = deps.devinService;
  // Correction 01 (Luna r1 finding 2): deletes record here so the quiescence
  // wiring can gate the missing-session branch on awaited termination acks or
  // the bounded deletion grace instead of raw registry absence.
  const deletedSessionCessation = deps.deletedSessionCessation;

  // Contract 1.34.0 child surfacing: automatic parent linkage fallback fed by
  // the pi tool event stream (header-first linkage needs no correlation).
  const bashCorrelator = new InFlightBashCorrelator();

  // Contract 1.54.0 (C5): last-resort parent linkage — resolve the CALLER from
  // the unix-socket peer credentials and its /proc ancestry session identity.
  // The ss snapshot is narrowed to this server's socket path; degradations are
  // logged rate-limited and always fail closed.
  const peerParentResolver = deps.peerParentResolver
    ?? createPeerParentResolver({
      socketPath: config.internalApiSocketPath,
      registry: sessionRegistry as unknown as LinkageRegistry,
      warn: (message) => logger.warn(message),
    });

  type ParentLinkSource = 'header' | 'body' | 'bash' | 'peer' | 'declared';

  /** A child eligible for parent linkage (single create, batch create). */
  interface LinkChildTarget {
    sessionId: string;
    sessionPath: string;
    runtime: SessionRuntime;
    model?: string;
    modelSelector?: string;
    resolvedModel?: string;
    cwd: string;
  }

  /** Persist a resolved (managed) parent link and fan out `child_dispatched`
   *  to the parent's broker key and the browser surface. */
  async function persistManagedLink(child: LinkChildTarget, parentLink: ParentLink, parentSource: ParentLinkSource): Promise<{ parentSessionId: string; parentSource: ParentLinkSource }> {
    await sessionRegistry.patchSessionMeta(child.sessionId, { parentSessionId: parentLink.parentSessionId, parentSource });
    const card = buildChildDispatchedCard({
      childSessionId: child.sessionId,
      runtime: child.runtime,
      model: child.model,
      modelSelector: child.modelSelector,
      resolvedModel: child.resolvedModel,
      cwd: child.cwd,
      parentSessionId: parentLink.parentSessionId,
    });
    const timestamp = Date.now();
    try {
      broker.publish(parentLink.parentBrokerKey, { type: 'child_dispatched', timestamp, data: { sessionId: parentLink.parentSessionId, child: card } } as NormalizedEvent);
    } catch { /* non-fatal */ }
    try {
      onBrowserMessage?.({ type: 'child_dispatched', sessionId: parentLink.parentSessionId, child: card });
    } catch { /* non-fatal */ }
    try {
      await childLinks.linkChild(
        { sessionId: child.sessionId, sessionPath: child.sessionPath, runtime: child.runtime, model: card.model },
        parentLink,
      );
    } catch { /* non-fatal */ }
    return { parentSessionId: parentLink.parentSessionId, parentSource };
  }

  /** Contract 1.34.0/1.54.0/1.63.0 child linkage, shared by single create and
   *  batch create (correction 01): header, then body parentSessionId, then
   *  in-flight bash correlation, then peer-credential caller resolution.
   *  Contract 1.63.0 (step 1i.2 B): a body value explicitly marked
   *  `parentKind: "native"` is an opaque native session id — it is persisted
   *  as parentSource "declared" without registry resolution (the header still
   *  wins when it resolves). Persists the linkage, fans out `child_dispatched`
   *  (managed parents only), and registers the terminal-turn fan-out. Returns
   *  null (silently unlinked, display-only) when nothing attributes the
   *  caller; an unmarked explicit value that fails to resolve stays unlinked
   *  — the peer walk never overrides what the caller named. */
  async function linkChildFromRequest(
    req: IncomingMessage,
    child: LinkChildTarget,
    bodyParentId?: string,
    parentKind?: 'native',
  ): Promise<{ parentSessionId: string; parentSource: ParentLinkSource } | null> {
    try {
      const headerValue = req.headers['x-parent-session'] as string | undefined;
      if (parentKind === 'native' && bodyParentId?.trim()) {
        // A resolvable header keeps its header precedence; an unresolvable one
        // does not shadow the explicit native declaration.
        const viaHeader = headerValue?.trim() ? await childLinks.resolveParent(headerValue, undefined) : null;
        if (viaHeader) return await persistManagedLink(child, viaHeader, 'header');
        // Declared native parent: opaque id, persisted as parentSource
        // "declared". No broker/browser fan-out and no child_turn_ended
        // subscription — the native parent is not a Pi Web UI session, so it
        // has no broker key to publish to.
        const declaredParentId = bodyParentId.trim();
        // Belt and braces (correction round 1): the route schemas already
        // reject non-opaque values, but no unvalidated string may ever reach
        // patchSessionMeta as a declared parent — fail safe (unlinked), never
        // fatal, mirroring linkage's display-only contract.
        if (!nativeParentIdSchema.safeParse(declaredParentId).success) {
          logger.warn(`native parent linkage refused a non-opaque parent id (${declaredParentId.length} chars); child left unlinked`);
          return null;
        }
        await sessionRegistry.patchSessionMeta(child.sessionId, { parentSessionId: declaredParentId, parentSource: 'declared' });
        return { parentSessionId: declaredParentId, parentSource: 'declared' };
      }
      const explicit = pickExplicitParentId(headerValue, bodyParentId);
      let parentLink: ParentLink | null = null;
      let parentSource: ParentLinkSource | undefined;
      if (explicit) {
        parentLink = await childLinks.resolveParent(explicit, undefined);
        parentSource = headerValue?.trim() ? 'header' : 'body';
      } else {
        const correlatedKey = bashCorrelator.correlate();
        if (correlatedKey) {
          parentLink = await childLinks.resolveParent(undefined, correlatedKey);
          if (parentLink) parentSource = 'bash';
        }
        if (!parentLink) {
          const peer = await peerParentResolver.resolve(req);
          if (peer) {
            parentLink = await childLinks.resolveParent(peer.sessionId, undefined);
            if (parentLink) parentSource = 'peer';
          }
        }
      }
      if (!parentLink || !parentSource) return null;
      return await persistManagedLink(child, parentLink, parentSource);
    } catch (linkError) {
      logger.warn('child linkage failed (non-fatal):', linkError instanceof Error ? linkError.message : String(linkError));
      return null;
    }
  }

  const claudeSessionDir = deps.claudeSessionDir ?? config.claudeSessionDir;
  const claudeProjectsDir = deps.claudeProjectsDir ?? resolveClaudeProjectsRoot();
  const antigravitySessionDir = deps.antigravitySessionDir ?? config.antigravitySessionDir;
  const devinSessionDir = deps.devinSessionDir ?? config.devinSessionDir;
  const preferencesPath = deps.preferencesPath ?? PREFS_FILE;
  const nativeRoots = {
    claudeProjectsDir,
    commandCodeCliHomeDir: deps.commandCodeCliHomeDir ?? config.commandCodeCliHomeDir,
    commandCodeNativeHomeDir: deps.commandCodeNativeHomeDir ?? config.commandCodeNativeHomeDir,
    opencodeStorageDir: deps.opencodeStorageDir ?? config.opencodeStorageDir,
    antigravityConversationsDir: deps.antigravityConversationsDir ?? config.antigravityNativeConversationsDir,
    antigravityDesktopConversationsDir: deps.antigravityDesktopConversationsDir ?? config.antigravityNativeDesktopConversationsDir,
    devinNativeSessionsDb: deps.devinNativeSessionsDb ?? config.devinNativeSessionsDb,
  };
  const blockedPiProviders = deps.blockedPiProviders ?? config.internalApiBlockedPiProviders;
  // I2 (contract 1.58.1): settle-sweep cadence for undelivered queued Pi
  // follow-ups after a session settles idle.
  const followUpSettleSweepIntervalMs = deps.followUpSettleSweepIntervalMs ?? 30_000;
  const runReceipts = deps.runReceiptManager ?? new RunReceiptManager({
    store: new RunReceiptStore(deps.runReceiptDir),
    idempotencyTtlMs: deps.runReceiptIdempotencyTtlMs,
  });
  // Lane A correction §3 (was B6): receipt-scoped terminal cleanup, registered
  // as a TERMINAL LISTENER rather than at one call site, because every way a run
  // can end must release its own still-queued item. Identity-based
  // (`cancelQueuedItem(runId)`), so it can only remove that item: never the
  // session's executing turn, never a FIFO neighbour.
  runReceipts.addTerminalListener((receipt) => {
    void cleanupTerminalQueuedItem(receipt.runId, receipt.sessionId, receipt.runtime, receipt);
  });

  // C3a (contract 1.58.0): latest completion per session. The registry feeds
  // from two sources — the run-receipt capture (source {runId}) and the
  // broker observation tap below (source session_turn, which sees every
  // turn source including receipt-less goal-engine continuations).
  const sessionCompletionRegistry = deps.sessionCompletionRegistry ?? new SessionCompletionRegistry();
  runReceipts.addCompletionListener(({ sessionId, runtime, receipt }) => {
    try {
      sessionCompletionRegistry.record(sessionId, {
        source: { runId: receipt.runId },
        capturedAt: receipt.terminalAt ?? new Date().toISOString(),
        runtime,
        ...(receipt.completion ? { completion: receipt.completion, ...(receipt.completionDelimiter ? { delimiter: receipt.completionDelimiter } : {}) } : {}),
        ...(receipt.completionError ? { completionError: receipt.completionError } : {}),
      });
    } catch { /* surface capture is best-effort */ }
  });
  const completionTap = new SessionCompletionTap({ registry: sessionCompletionRegistry });
  // C2 (contract 1.57.0): post-terminal response fence window. A synchronous
  // dispatch whose receipt is already terminal waits at most this long for its
  // runtime to hand the dispatch chain back before responding from the receipt
  // (RUN_TRANSPORT_LOST) — a terminal receipt can no longer mean a silent request.
  const postTerminalSettleMs = deps.postTerminalSettleMs ?? config.internalApiPostTerminalSettleMs;
  // Priority model (server-derived; callers cannot self-declare a class):
  //   P0 — human/browser prompts: enter via WebSocket and are bounded per-session
  //        (one active turn per WS session) and by the runtime's maxSessions cap;
  //        they do NOT go through this Internal API arbiter. The arbiter's role re:
  //        P0 is to cap P2/P3 so the shared service keeps capacity for the browser.
  //        CAVEAT: Phase 4 preserves GLOBAL service slack for P0 but does NOT
  //        guarantee runtime-specific P0 admission under same-runtime P2/P3
  //        saturation (P2/P3 share the runtime's maxSessions); per-runtime priority
  //        isolation is Phase 6.
  //   P1 — Agent OS control operations (cancel, evidence, run-receipt, session
  //        control, approval response, delete): run through the bounded controlLane
  //        (concurrency cap + queue), NOT execution admission, so P2/P3 saturation
  //        cannot block them at the admission layer.
  //   P2 — ordinary Internal API prompt execution: acquires below, bounded by
  //        executionCapacity (= maxActiveTurns - controlReserve).
  //   P3 — server/config-assigned bulk work.
  // SCOPE: this caps P2/P3 execution capacity and bounds control concurrency. It
  // does NOT, by itself, protect control from shared-resource contention (event
  // loop, memory, sockets) caused by in-flight P2 turns — that requires process
  // isolation (Phase 6 per-session cgroups).
  const admission = deps.admissionController ?? new AdmissionController();
  // Lane A (W1): targeted removal of ONE queued delivery. The run manager owns the
  // clock (a queued receipt that exceeded its absolute acceptance ceiling) but only
  // the runtime owns the queue, so the route binds this late exactly like the
  // quarantine source above. This keeps `server.ts` (excluded from this lane) out
  // of the change: the seam is registered here, where the Devin service is already
  // in scope.
  runReceipts.setCancelQueuedDelivery(async (runId, sessionId, runtime) => {
    if (runtime !== 'devin' || !devinService) return 'unknown';
    return devinService.cancelQueuedItem(sessionId, runId);
  });
  // Contract 1.62.0 (W2-f): let admission refusals name quarantined lease debt.
  if (typeof admission.setQuarantineSource === 'function' && typeof runReceipts.getQuarantinedByRuntime === 'function') {
    admission.setQuarantineSource(() => ({
      byRuntime: runReceipts.getQuarantinedByRuntime(),
      oldestAgeMs: runReceipts.getQuarantinedOldestAgeMs(),
    }));
  }
  // B4 (contract 1.51.0): a `draining` admission refusal is not capacity
  // throttling. It gets its own code and a Retry-After sized to a restart, so
  // callers (and goal control / wakes, which reuse this pipeline) can tell
  // "retry after the deploy" from "the server is busy".
  const drainRetryAfterSeconds = Number.isInteger(deps.drainRetryAfterSeconds) && (deps.drainRetryAfterSeconds as number) > 0
    ? deps.drainRetryAfterSeconds as number
    : DEFAULT_DRAIN_RETRY_AFTER_SECONDS;
  const refusalCode = (error: AdmissionCapacityError): ErrorCode => (
    error.reason === 'draining' ? ErrorCode.SERVER_DRAINING : ErrorCode.ADMISSION_CAPACITY_EXHAUSTED
  );
  const refusalRetryAfter = (error: AdmissionCapacityError): number => (
    error.reason === 'draining' ? drainRetryAfterSeconds : error.retryAfterSeconds
  );
  // Bounded control lane (P0/P1 guardrail): control operations bypass execution
  // admission but are NOT unbounded — this caps concurrent control-handler
  // executions and queues excess (up to a timeout), so a control flood cannot
  // monopolise the shared event loop/memory/sockets that P0/P1 also depend on.
  // maxConcurrent=8 is sized well above the expected control-op rate (cancel/
  // evidence/receipt/control/approval/delete are lightweight read/state ops);
  // maxQueued=16 bounds a flood with fail-fast 503 + Retry-After. Both tunable
  // via deps.controlLane. (emergency/control ops bypass execution admission but
  // must NOT be unbounded — this lane is their guardrail.)
  const controlLane = deps.controlLane ?? new BoundedControlLane(8, 5000, 16);
  // B2 (R1 finding): session disposal (DELETE) frees memory, so it must stay
  // available at every pressure level. It is exempt from the critical-memory
  // control floor and runs in its own small lane, so neither a control flood
  // nor the floor can refuse the operation that relieves pressure. (Abort is
  // floor-exempt too, but stays on the control lane.)
  const disposalLane = deps.disposalLane ?? new BoundedControlLane(4, 5000, 32);

  /** B2: one response shape for every admission refusal: 503 for pressure
   * (memory, PID, host, heap, event-loop lag, draining), 429 for turn-slot
   * saturation; ADMISSION_CAPACITY_EXHAUSTED (B4: SERVER_DRAINING when
   * draining) + reason + Retry-After. */
  function sendAdmissionRefusal(res: ServerResponse, error: unknown, extra: Record<string, unknown> = {}): void {
    const capacityError = error instanceof AdmissionCapacityError ? error : new AdmissionCapacityError('global_limit');
    const retryAfterSeconds = refusalRetryAfter(capacityError);
    res.setHeader('Retry-After', String(retryAfterSeconds));
    sendJson(res, admissionRefusalHttpStatus(capacityError.reason), {
      ...enrichedErrorBody(refusalCode(capacityError), capacityError.message),
      ...admissionRefusalFields(capacityError),
      retryAfterSeconds,
      ...extra,
    });
  }

  /**
   * Contract 1.61.0: a Claude SDK profile at its maxConcurrent cap refuses a
   * NEW turn up front. Returns the capacity row when the session's profile is
   * full. Callers invoke it before a run receipt is created; steer (joins a
   * live turn) never calls it. The in-service throw stays as the last line.
   */
  function profileCapacityFull(entry: { sdkType?: string; claudeProfileId?: string }) {
    if (entry.sdkType !== 'claude' || !entry.claudeProfileId) return undefined;
    if (typeof claudeService.getProfileCapacity !== 'function') return undefined;
    const capacity = claudeService.getProfileCapacity(entry.claudeProfileId);
    return capacity && capacity.active >= capacity.maxConcurrent ? capacity : undefined;
  }

  function profileCapacityMessage(capacity: { profileId: string; maxConcurrent: number; active: number }): string {
    return `Claude profile '${capacity.profileId}' is at its maxConcurrent cap (${capacity.active}/${capacity.maxConcurrent} active turns)`;
  }

  function sendProfileCapacityRefusal(res: ServerResponse, capacity: { profileId: string; maxConcurrent: number; active: number }): void {
    const retryAfterSeconds = admission.snapshot().retryAfterSeconds;
    res.setHeader('Retry-After', String(retryAfterSeconds));
    sendJson(res, 429, {
      ...enrichedErrorBody(ErrorCode.PROFILE_CAPACITY_EXHAUSTED, profileCapacityMessage(capacity)),
      profileId: capacity.profileId,
      maxConcurrent: capacity.maxConcurrent,
      active: capacity.active,
      retryAfterSeconds,
    });
  }

  /** Run a short control-side operation without consuming an execution permit.
   * Joined steering only owns delivery into an existing runtime turn; the
   * control lane bounds that delivery but is released before the joined turn
   * reaches its terminal boundary. */
  async function withControlLane<T>(operation: () => T | Promise<T>): Promise<T> {
    const slot = await controlLane.acquire();
    try {
      return await operation();
    } finally {
      slot.release();
    }
  }

  // Per-session disposal registry: every per-session resource (queued-run
  // correlations, observers, timers, snapshots, drain handles) registers a
  // dispose handle here so handleDeleteSession and shutdown tear them all down
  // in one place, and late callbacks are tombstoned. This is the ownership seam
  // that prevents deleted sessions from leaving live timers/queues/observers.
  const disposal = deps.disposal ?? new SessionDisposalRegistry();
  // A synchronous, process-local claim closes the gap between the liveness
  // pre-flight and runtime dispatch when two Internal API callers race.
  const activeDirectDispatchTokens = new Map<string, number>();
  const nextDirectDispatchToken = new Map<string, number>();
  interface QueuedPiRunCorrelation {
    runId: string;
    message: string;
    delivered: boolean;
    awaitingMessageStart: boolean;
    queueIndex?: number;
    sessionPath: string;
  }
  const queuedPiRuns = new Map<string, QueuedPiRunCorrelation[]>();
  const queuedPiObservers = new Map<string, (event: unknown) => void>();
  const queuedPiEventChains = new Map<string, Promise<void>>();
  const queuedPiLastFollowUp = new Map<string, string[]>();
  /** Correction 01: events handed to the per-session chain but not yet fully
   * processed (the chain lags on receipt IO). The drop reconcile defers while
   * this is non-zero so a sweep tick can never read live-SDK state that is
   * ahead of the chain's own processing (post-drain lag under load). */
  const queuedPiChainDepth = new Map<string, number>();
  const queuedRunDisposalRegistered = new Set<string>();

  function claimDirectDispatch(sessionId: string): { token: number; release: () => void } | undefined {
    if (activeDirectDispatchTokens.has(sessionId)) return undefined;
    const token = (nextDirectDispatchToken.get(sessionId) ?? 0) + 1;
    nextDirectDispatchToken.set(sessionId, token);
    activeDirectDispatchTokens.set(sessionId, token);
    let released = false;
    return {
      token,
      release: () => {
        if (released) return;
        released = true;
        if (activeDirectDispatchTokens.get(sessionId) === token) activeDirectDispatchTokens.delete(sessionId);
      },
    };
  }

  // W2-b (contract 1.62.0): stalled-goal monitor, assigned once the route helpers it needs exist.
  const goalStall: { monitor?: GoalStallMonitor } = {};

  /**
   * Per-session event broker. Long-lived: subscribers added via
   * `GET /sessions/:id/events` persist across prompts and across clients.
   * Every Internal-API prompt path publishes events here so any open
   * subscriber sees them in real time.
   */
  const broker = new InternalApiEventBroker({
    replayBufferSize: 100,
    // C3a (contract 1.58.0): observation tap for the latest-completion-per-session
    // surface. Fired at publish() entry — pre-rate-limit, pre-coalescing — so the
    // tap always sees the full delta stream; covers EVERY turn source (Internal
    // API, browser, goal-engine and other extension continuations) and every
    // runtime that publishes here.
    onPublish: (key, event) => completionTap.observe(key, event),
    // Contract 1.62.0 (W2-a): stamp the stable top-level goalId on every
    // goal_state / goal_end, whichever runtime path published it.
    eventEnricher: (key, event) => {
      if (event.type !== 'goal_state' && event.type !== 'goal_end') {
        goalStall.monitor?.observe(key, event.type, undefined); // W2-b: any event is session activity
        return event;
      }
      const data = (event as { data?: unknown }).data;
      const stamped = stampGoalEventData(getGoalIdStore(), key, event.type, data);
      goalStall.monitor?.observe(key, event.type, stamped);
      return stamped === data ? event : ({ ...event, data: stamped } as NormalizedEvent);
    },
    // Deletion fence: once a session is tombstoned in the disposal registry,
    // a late runtime event cannot recreate the broker replay buffer or notify
    // subscribers. The predicate is keyed on the broker key, which for Pi is
    // the sessionPath — handleDeleteSession tombstones that alias too.
    isSessionDisposed: (key) => disposal.isDisposed(key),
  });

  // Claude SDK delivers an event to the prompt callback and then to API
  // observers as the same object. A joined steer needs the event for its own
  // receipt/caller, but must not publish a second copy to the global broker.
  // Keep the mark per broker key so an unusual shared event object cannot be
  // suppressed if it is legitimately routed to two sessions.
  const brokerPublishedEvents = new WeakMap<object, Set<string>>();
  function publishBrokerEventOnce(sessionId: string, event: NormalizedEvent): void {
    if (typeof event !== 'object' || event === null) {
      broker.publish(sessionId, event);
      return;
    }
    const publishedFor = brokerPublishedEvents.get(event);
    if (publishedFor?.has(sessionId)) return;
    broker.publish(sessionId, event);
    const next = publishedFor ?? new Set<string>();
    next.add(sessionId);
    brokerPublishedEvents.set(event, next);
  }

  // Contract 1.34.0 child surfacing: child link registry (created after the
  // broker; fans child terminal turns out to the parent's broker key and the
  // browser bridge).
  const childLinks = new ChildLinkRegistry({
    broker,
    broadcast: (message) => {
      try { onBrowserMessage?.(message); } catch { /* non-fatal */ }
    },
    publish: (key, event) => {
      try {
        broker.publish(key, { type: event.type, timestamp: event.timestamp, data: event.data } as NormalizedEvent);
      } catch { /* non-fatal */ }
    },
    registry: sessionRegistry as unknown as LinkageRegistry,
  });

  /** Track Pi/OpenCode sessions we have already attached a long-lived observer to. */
  const piObservedSessions = new Set<string>();
  const opencodeObservedSessions = new Set<string>();
  const commandCodeObservedSessions = new Set<string>();
  /**
   * The exact long-lived broker-feeding callback attached for a session, keyed
   * by the broker key (Pi: sessionPath; OpenCode: sessionId). Retained so
   * handleDeleteSession can remove the precise callback on unload/delete instead
   * of leaking it (and its idempotency key) for the process lifetime.
   */
  const piObserverByPath = new Map<string, (event: unknown) => void>();
  const opencodeObserverById = new Map<string, (event: NormalizedEvent) => void>();

  /**
   * Attach a long-lived api observer to a Pi session so events emitted by
   * ANY client (not just the Internal API) flow into the broker. Safe to
   * call repeatedly; idempotent.
   */
  function attachPiObserverIfNeeded(sessionPath: string): void {
    if (piObservedSessions.has(sessionPath)) return;
    const observer = (event: unknown) => {
      try {
        // Contract 1.34.0: feed the in-flight bash correlator (parent linkage
        // fallback) before publishing.
        bashCorrelator.observe(sessionPath, event as { type: string });
        broker.publish(sessionPath, event as NormalizedEvent);
      } catch {
        /* non-fatal */
      }
    };
    try {
      multiSessionManager.addApiObserver(sessionPath, observer);
      piObservedSessions.add(sessionPath);
      piObserverByPath.set(sessionPath, observer);

      // Contract 1.34.0 (child surfacing): bridge the subagent extension's
      // background-task UI messages into a `background_child_state` broker
      // event + structured browser message, using the on-disk snapshot as
      // truth. Same disposal key as the observer itself.
      void sessionRegistry.getByPath(sessionPath).then((entry) => {
        if (!entry) return;
        const backgroundBridge = createPiBackgroundChildBridge({
          sessionId: entry.id,
          readChildren: () => readBackgroundTasksSnapshot(sessionPath),
          publish: (event) => {
            try {
              broker.publish(sessionPath, { type: event.type, timestamp: event.timestamp, data: event.data } as NormalizedEvent);
            } catch { /* non-fatal */ }
          },
          broadcast: (message) => {
            try { onBrowserMessage?.(message); } catch { /* non-fatal */ }
          },
        });
        try {
          multiSessionManager.addExtensionUiObserver?.(sessionPath, backgroundBridge);
          disposal.register(sessionPath, 'pi-background-child-bridge', () => {
            multiSessionManager.removeExtensionUiObserver?.(sessionPath, backgroundBridge);
          });
        } catch { /* non-fatal */ }
      }).catch(() => { /* registry race — retried on next attach */ });

      // Contract 1.27.0 (goal function): bridge goal-engine extension UI
      // messages into broker `goal_state` / `goal_end` events, using the
      // on-disk goal state as truth. The bridge lives and dies with this
      // session's broker observer (same disposal key).
      const goalBridge = createPiGoalEventBridge({
        readProjection: () => readProjectPiGoalState(sessionPath),
        publish: (event) => {
          broker.publish(sessionPath, {
            type: event.type,
            timestamp: event.timestamp,
            data: event.data,
          } as NormalizedEvent);
        },
      });
      multiSessionManager.addExtensionUiObserver?.(sessionPath, goalBridge);

      // Own the observer teardown in the disposal registry (broker key = path)
      // so handleDeleteSession/shutdown detach it, not just the manual path.
      disposal.register(sessionPath, 'pi-broker-observer', () => {
        multiSessionManager.removeApiObserver?.(sessionPath, observer);
        multiSessionManager.removeExtensionUiObserver?.(sessionPath, goalBridge);
        piObserverByPath.delete(sessionPath);
        piObservedSessions.delete(sessionPath);
      });
    } catch {
      /* session may not be loaded yet; retry on next prompt */
    }
  }

  /**
   * Attach a long-lived observer to an OpenCode session so plugin-driven turns
   * (for example goal-engine auto-continuations started inside OpenCode rather
   * than through this API) still flow into the broker and durable watches.
   */
  function attachOpenCodeObserverIfNeeded(sessionId: string): void {
    if (opencodeObservedSessions.has(sessionId)) return;
    const observer = (event: NormalizedEvent) => {
      try {
        broker.publish(sessionId, event);
      } catch {
        /* non-fatal */
      }
    };
    try {
      opencodeService.addApiObserver(sessionId, observer);
      opencodeObservedSessions.add(sessionId);
      opencodeObserverById.set(sessionId, observer);
      // Own the observer teardown in the disposal registry (broker key = id).
      disposal.register(sessionId, 'opencode-broker-observer', () => {
        opencodeService.removeApiObserver?.(sessionId, observer);
        opencodeObserverById.delete(sessionId);
        opencodeObservedSessions.delete(sessionId);
      });
    } catch {
      /* session may not be loaded yet; retry on next prompt/watch */
    }
  }

  /**
   * Attach a long-lived observer to a Command Code session so events from ANY
   * turn source (Internal API dispatch, browser, follow-ups) flow into the
   * broker and durable watches. CommandCodeService publishes every journaled
   * event to its apiObservers, so this is the single attach point needed.
   */
  function attachCommandCodeObserverIfNeeded(sessionId: string): void {
    if (!commandCodeService || commandCodeObservedSessions.has(sessionId)) return;
    const observer = (event: unknown) => {
      try {
        broker.publish(sessionId, event as NormalizedEvent);
        // Contract 1.27.0 (goal function): after each Command Code turn ends,
        // re-read the goal-runner state file and publish goal_state/goal_end
        // when the projection changed (the mod's state file is the truth).
        const normalized = event as NormalizedEvent;
        if (normalized?.type === 'agent_end') void publishCommandCodeGoalStateIfChanged(sessionId);
      } catch { /* non-fatal */ }
    };
    try {
      commandCodeService.addApiObserver(sessionId, observer);
      commandCodeObservedSessions.add(sessionId);
      // Own the observer teardown in the disposal registry (broker key = id)
      // so handleDeleteSession/shutdown detach it.
      disposal.register(sessionId, 'commandcode-broker-observer', () => {
        commandCodeService.removeApiObserver?.(sessionId, observer);
        commandCodeObservedSessions.delete(sessionId);
      });
    } catch {
      /* session may not be loaded yet; retry on next prompt/watch */
    }
  }

  /** Pin a session via the right runtime service. Used by watch registration. */
  async function pinSessionById(sessionId: string, claimId = 'web-ui'): Promise<boolean> {
    const commandCodeEntry = await commandCodeService?.getSession(sessionId);
    if (commandCodeEntry) return commandCodeService?.pinSession(sessionId, claimId) ?? false;
    const entry = await getNonCommandCodeRegistryEntry(sessionId);
    if (!entry) return false;
    if (entry.sdkType === 'claude') return claudeService.pinSession(sessionId, claimId);
    if (entry.sdkType === 'opencode') return opencodeService.pinSession(sessionId, claimId);
    if (entry.sdkType === 'antigravity') return antigravityService.pinSession(sessionId, claimId);
    if (entry.sdkType === 'devin') return devinService?.pinSession(sessionId, claimId) ?? false;
    return multiSessionManager.pinSession(entry.path, claimId);
  }

  /** Revoke one source-owned runtime claim via the right service. */
  async function unpinSessionById(sessionId: string, claimId = 'web-ui'): Promise<boolean> {
    const commandCodeEntry = await commandCodeService?.getSession(sessionId);
    if (commandCodeEntry) return commandCodeService?.unpinSession(sessionId, claimId) ?? false;
    const entry = await getNonCommandCodeRegistryEntry(sessionId);
    if (!entry) return false;
    if (entry.sdkType === 'claude') return claudeService.unpinSession(sessionId, claimId);
    if (entry.sdkType === 'opencode') return opencodeService.unpinSession(sessionId, claimId);
    if (entry.sdkType === 'antigravity') return antigravityService.unpinSession(sessionId, claimId);
    if (entry.sdkType === 'devin') return devinService?.unpinSession(sessionId, claimId) ?? false;
    return multiSessionManager.unpinSession(entry.path, claimId);
  }

  function isSessionPinnedByEntry(entry: RegistryEntry): boolean {
    if (entry.sdkType === 'claude') return claudeService.isSessionPinned(entry.id);
    if (entry.sdkType === 'opencode') return opencodeService.isSessionPinned(entry.id);
    if (entry.sdkType === 'antigravity') return antigravityService.isSessionPinned(entry.id);
    if (entry.sdkType === 'devin') return devinService?.isSessionPinned(entry.id) ?? false;
    return multiSessionManager.isSessionPinned(entry.path);
  }

  /**
   * Long-horizon watch manager. Subscribes to the same broker the prompt and
   * `/events` paths feed, so a watch records condition firings to a durable
   * ledger regardless of whether any client is connected.
   *
   * The opt-in onFire wake action dispatches through this injected adapter so
   * every wake takes the same receipted, admission-controlled, injection-
   * checked path a normal Internal API prompt takes — the watch layer only
   * decides *when*, never *how*.
   */
  const watchManager = new WatchManager({
    broker,
    storeDir: deps.watchDir,
    pinSession: pinSessionById,
    unpinSession: unpinSessionById,
    dispatchWake: dispatchWatchWake,
    // Watch-defect brief fix 1: a watch registered on a Pi session that is not
    // already streaming must still receive events — attach the long-lived
    // broker-feeding observer at registration and at restart rehydration.
    ensureObserver: attachPiObserverIfNeeded,
    // Restart downtime reconciliation source: registry last-activity first
    // (all runtimes indexed), file mtime fallback for on-disk JSONL sessions.
    // B4: runs this boot recovered as restart-interrupted fire their watches.
    getRestartInterruptedRuns: deps.getRestartInterruptedRuns,
    // B4.1: receipt-less busy sessions the drain cut off fire the same watches.
    getRestartInterruptedBusySessions: deps.getRestartInterruptedBusySessions,
    getSessionLastActivity: async (sessionPath) => {
      try {
        const entry = await sessionRegistry.get(sessionPath)
          ?? await sessionRegistry.getByPath(sessionPath);
        if (entry?.lastActivity) {
          const t = Date.parse(entry.lastActivity);
          if (Number.isFinite(t)) return t;
        }
      } catch { /* fall through to mtime */ }
      try {
        const st = await stat(sessionPath);
        if (st.isFile()) return st.mtimeMs;
      } catch { /* unknown */ }
      return undefined;
    },
    // Contract 1.47.0 (C4) fireIfSettled: the subject is settled when its
    // runtime reports it idle AND its most recent run receipt is terminal.
    getSubjectSettlement: async ({ sessionId, runtime }) => {
      await runReceipts.init();
      let busy: boolean;
      if (runtime === 'commandcode') {
        busy = commandCodeService?.isRunning(sessionId) ?? false;
      } else {
        const subjectEntry = await getNonCommandCodeRegistryEntry(sessionId);
        busy = subjectEntry ? evidenceStatus(subjectEntry) === 'running' : false;
      }
      if (busy) return { settled: false, reason: 'busy' };
      const runs = runReceipts.listBySession(sessionId);
      if (runs.length === 0) return { settled: false, reason: 'no_runs' };
      const last = runs.reduce((latest, run) => (
        Date.parse(run.acceptedAt) >= Date.parse(latest.acceptedAt) ? run : latest
      ));
      const terminal = last.status === 'completed' || last.status === 'failed'
        || last.status === 'cancelled' || last.status === 'interrupted';
      if (!terminal) {
        return { settled: false, reason: 'last_run_not_terminal', lastRunId: last.runId, lastRunStatus: last.status };
      }
      return { settled: true, lastRunId: last.runId, lastRunStatus: last.status };
    },
    // Contract 1.34.0 watch surfacing: fan watch_registered / watch_fired out
    // to the arming session's broker key + browser bridge.
    surface: (record, event) => {
      const key = record.sourceBrokerKey ?? record.sourceSessionId;
      if (!key) return;
      try {
        broker.publish(key, { type: event.type, timestamp: event.timestamp, data: event.data } as NormalizedEvent);
      } catch { /* non-fatal */ }
      try {
        onBrowserMessage?.({ type: event.type, ...(event.data as Record<string, unknown>) });
      } catch { /* non-fatal */ }
    },
  });

  // Watch-defect brief fix 2 (boot half): rehydrate persisted active watches
  // eagerly at route construction — restart survival must not wait for the
  // first watch-endpoint touch, or events emitted between boot and first poll
  // would be missed. Non-fatal: a failed rehydration surfaces on the next
  // explicit watch call, which retries init().
  void watchManager.init().catch((error) => {
    logger.warn('[WatchManager] boot rehydration failed (will retry on next watch call):', error instanceof Error ? error.message : String(error));
  });

  // C2 (contract 1.57.0): a run the start watchdog terminalises as
  // NEVER_STARTED never emits a runtime agent_end — without this sink the
  // parent's standing watch on that child would wait forever. The watchdog
  // decision fires completion-type watch conditions through the ordinary
  // event path, flagged runNeverStarted. The operator notification is wired
  // separately at construction (server.ts).
  runReceipts.addNeverStartedListener?.((receipt) => {
    void watchManager.notifyRunNeverStarted({
      sessionId: receipt.sessionId,
      runId: receipt.runId,
      runtime: receipt.runtime,
      acceptedAt: receipt.acceptedAt,
      startWindowMs: receipt.liveness?.watchdog?.startWindowMs ?? config.internalApiRunStartWindowMs,
      errorCode: receipt.errorCode ?? 'NEVER_STARTED',
    }).catch(() => { /* best-effort: the receipt is already terminal */ });
  });

  /**
   * Execute one watch wake as a detached, receipted prompt on the target
   * session. Mirrors the dispatch decisions of POST /sessions/:id/prompt
   * (busy checks, follow_up idle promotion, admission) but always detaches:
   * the watch handler must never block the event loop on a model turn.
   */
  async function dispatchWatchWake(input: WatchWakeDispatchInput): Promise<WatchWakeDispatchResult> {
    const { targetSessionId, message, mode, idempotencyKey } = input;

    // Same operator safety gate as the human/browser prompt path: a wake
    // message is composed from child-controlled text when includeEvidence is
    // set, so it must pass prompt-injection detection before reaching a model.
    const injectionCheck = detectPromptInjection(message);
    if (injectionCheck.detected) {
      return { status: 'failed', errorCode: ErrorCode.PROMPT_INJECTION, detail: 'Wake message failed prompt-injection detection' };
    }

    const commandCodeEntry = await commandCodeService?.findSession(targetSessionId);
    if (commandCodeEntry) {
      // Command Code: busy targets refuse (no queueing on the API path); idle
      // targets dispatch a plain detached prompt.
      const busy = commandCodeService!.isRunning(targetSessionId)
        || (await commandCodeService!.getSession(targetSessionId))?.state === 'running';
      if (busy) return { status: 'failed', errorCode: ErrorCode.SESSION_BUSY };
      return dispatchWatchWakeReceipted({
        targetSessionId,
        runtime: 'commandcode',
        record: commandCodeEntry,
        message,
        mode,
        dispatchMode: 'prompt',
        idempotencyKey,
      });
    }

    const entry = await getNonCommandCodeRegistryEntry(targetSessionId);
    if (!entry) return { status: 'failed', errorCode: ErrorCode.SESSION_NOT_FOUND };

    const runtime = entry.sdkType as SessionRuntime;
    const providerPolicyError = executionPolicyError(entry);
    if (providerPolicyError) {
      return { status: 'failed', errorCode: providerPolicyError.code, detail: providerPolicyError.message };
    }
    const busy = isSessionBusy(entry);
    // C2 (contract 1.57.0): the same explicit Pi busy refusals as the prompt
    // path — a wake into a compacting session would fail at the runtime, and a
    // follow_up wake behind no live turn would queue behind nothing.
    const busyRefusal = piBusyRefusal(entry, mode);
    if (busyRefusal) {
      return { status: 'failed', errorCode: ErrorCode.SESSION_BUSY, detail: busyRefusal.detail };
    }
    if (busy && mode === 'steer') {
      try {
        return await withControlLane(async () => {
          if (runtime === 'pi') {
            const agentSession = multiSessionManager.getAgentSession(entry.path);
            if (!agentSession) return { status: 'failed', errorCode: ErrorCode.SESSION_NOT_FOUND };
            await agentSession.steer(message);
            return { status: 'dispatched', deliveryKind: 'steer' };
          }
          if (runtime === 'claude' && await claudeService.getBackendMode() === 'sdk') {
            const steered = claudeService.steer(targetSessionId, message);
            return steered
              ? { status: 'dispatched', deliveryKind: 'steer' }
              : { status: 'failed', errorCode: ErrorCode.SESSION_NOT_STREAMING };
          }
          return { status: 'failed', errorCode: ErrorCode.SESSION_BUSY };
        });
      } catch (error) {
        return {
          status: 'failed',
          errorCode: error instanceof ControlLaneFullError ? 'WAKE_DISPATCH_UNAVAILABLE' : ErrorCode.SESSION_NOT_STREAMING,
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    }

    // follow_up: queued on a busy Pi target, idle-promoted to a plain prompt
    // when idle. Steer also promotes to prompt when idle. Unsupported busy
    // targets refuse honestly.
    let dispatchMode: PromptMode;
    if (!busy) dispatchMode = 'prompt';
    // devin-parity C3 (contract 1.69.0): Devin keeps a FIFO follow-up queue
    // drained between turns (the prompt path already queues there), so a wake
    // into a busy managed Devin parent queues instead of being lost.
    else if (mode === 'follow_up' && (runtime === 'pi' || runtime === 'devin')) dispatchMode = 'follow_up';
    else return { status: 'failed', errorCode: ErrorCode.SESSION_BUSY };
    return dispatchWatchWakeReceipted({
      targetSessionId,
      runtime,
      entry,
      message,
      mode,
      dispatchMode,
      deliveryKind: dispatchMode === 'follow_up' ? 'deferred-follow-up' : 'turn',
      idempotencyKey,
    });
  }

  /** Shared receipted dispatch for both wake branches. */
  async function dispatchWatchWakeReceipted(run: {
    targetSessionId: string;
    runtime: SessionRuntime;
    entry?: RegistryEntry;
    record?: CommandCodeInternalSessionRecord;
    message: string;
    mode: PromptMode;
    dispatchMode: PromptMode;
    deliveryKind?: 'turn' | 'deferred-follow-up';
    idempotencyKey: string;
  }): Promise<WatchWakeDispatchResult> {
    const { targetSessionId, runtime, message, mode, dispatchMode, idempotencyKey } = run;
    const deliveryKind = run.deliveryKind ?? 'turn';
    // Contract 1.61.0: refuse a wake turn on a capped profile before a receipt exists (transient: the watch retries).
    if (dispatchMode === 'prompt' && run.entry) {
      const full = profileCapacityFull(run.entry);
      if (full) return { status: 'failed', errorCode: ErrorCode.PROFILE_CAPACITY_EXHAUSTED, detail: profileCapacityMessage(full) };
    }
    const beginInput = {
      sessionId: targetSessionId,
      runtime,
      executionInstanceId: run.entry
        ? resolveExecutionInstanceId(run.entry)
        : run.record
          ? resolveExecutionInstanceId({ sdkType: 'commandcode' })
          : resolveExecutionInstanceId({ sdkType: runtime }),
      model: run.entry ? currentRunModel(run.entry) : run.record?.modelSelector,
      modelSelector: run.entry ? (run.entry.model ?? undefined) : run.record?.modelSelector,
      effort: run.record?.effort,
      defaultEffort: run.record?.defaultEffort,
      message,
      mode,
      dispatchMode,
      verbosity: 'answers' as const,
      detach: true,
      requireActiveTurn: false,
      idempotencyKey,
    } as const;
    let reservation;
    try {
      reservation = await runReceipts.beginRun(beginInput);
    } catch (error) {
      return { status: 'failed', errorCode: ErrorCode.INVALID_REQUEST, detail: error instanceof Error ? error.message : String(error) };
    }
    if (reservation.kind !== 'created') {
      // Same key + same payload replaying is fine (at-least-once dispatch); a
      // conflict means the key was burned on different content.
      if (reservation.kind === 'duplicate') return { status: 'dispatched', runId: reservation.receipt.runId, deliveryKind };
      return { status: 'failed', errorCode: ErrorCode.IDEMPOTENCY_KEY_CONFLICT };
    }
    const runId = reservation.receipt.runId;
    let lease: { release: () => void } | undefined;
    try {
      lease = await admission.acquire(runtime, 'P2');
    } catch (error) {
      await runReceipts.rejectBeforeDispatch(runId, { status: 'cancelled', errorCode: ErrorCode.ADMISSION_CAPACITY_EXHAUSTED });
      return {
        status: 'failed',
        errorCode: ErrorCode.ADMISSION_CAPACITY_EXHAUSTED,
        detail: error instanceof Error ? error.message : 'admission capacity exhausted',
      };
    }
    let released = false;
    const wrappedLease = {
      release: () => {
        if (released) return;
        released = true;
        lease!.release();
      },
    };
    runReceipts.attachLease(runId, wrappedLease);
    // Lane A (W1): a Devin follow-up is QUEUE acceptance, not dispatch. Recording
    // it as `started` before the service queues it is exactly the defect that
    // produced eight false NEVER_STARTED alerts (audit §2A): the start clock began
    // at acceptance and the notice claimed the message never ran while it waited
    // in the FIFO queue and later executed. Record `queued` here; the service's
    // awaited dequeue barrier stamps `started`.
    const devinQueued = runtime === 'devin' && dispatchMode === 'follow_up';
    try {
      if (devinQueued) await runReceipts.markQueued(runId);
      else await runReceipts.markStarted(runId);
    } catch {
      await runReceipts.rejectBeforeDispatch(runId, { status: 'failed', errorCode: ErrorCode.INTERNAL_ERROR }).catch(() => undefined);
      return { status: 'failed', errorCode: ErrorCode.INTERNAL_ERROR };
    }
    // Always detached: the watch must never wait on the model turn. The turn
    // outcome lands in the run receipt (pollable) and the session transcript.
    void (async () => {
      try {
        await executePromptWithReceipt(runId, targetSessionId, runtime, message, dispatchMode, () => undefined, () => undefined, wrappedLease);
      } catch (error) {
        logger.errorObject(`[InternalAPI] Watch wake ${idempotencyKey} failed for session ${targetSessionId} run=${runId}`, error);
      }
    })();
    logger.info(`[InternalAPI] Watch wake dispatched: runtime=${runtime} target=${targetSessionId} dispatchMode=${dispatchMode} runId=${runId}`);
    return { status: 'dispatched', runId, deliveryKind };
  }

  /**
   * API-pin expiry manager. Owns the time-bounded pin lifecycle for sessions
   * pinned through this API (create-time `pin:true` or `control {action:"pin"}`).
   * Only constructed when a pin directory is configured; otherwise pin requests
   * fall back to direct in-memory pinning (no TTL tracking).
   */
  const pinExpiry = deps.pinDir
    ? new PinExpiryManager({
        dir: deps.pinDir,
        pin: pinSessionById,
        unpin: unpinSessionById,
        defaultTtlMs: deps.pinDefaultTtlMs,
        maxTtlMs: deps.pinMaxTtlMs,
        intervalMs: deps.pinExpiryIntervalMs,
        logger: (message) => logger.info(`[InternalAPI/PinExpiry] ${message}`),
      })
    : undefined;
  const ready = pinExpiry
    ? pinExpiry.init().then(() => pinExpiry.start())
    : Promise.resolve();
  // `ready` is a startup contract: production awaits it before serving, and
  // shutdown() awaits it too. Attaching an observer here keeps that contract
  // intact (the promise still rejects for awaiters) while making sure a
  // consumer that never awaits readiness cannot turn an initialisation failure
  // into an unhandled rejection that takes down its host process — or fails an
  // entire Vitest run, which is how a test harness that deleted its temp dir
  // mid-initialisation turned this into a red CI pipeline.
  void ready.catch(() => { /* surfaced at whichever boundary awaits `ready` */ });

  async function shutdown(): Promise<void> {
    await ready.catch(() => { /* startup surfaces the original initialization error */ });
    pinExpiry?.stop();
    claudeGoalNudger?.stop();
    agyGoalSweeper?.stop();
    devinGoalSweeper?.stop();
    goalStall.monitor?.stop();
    await runReceipts.shutdown();
    disposal.disposeAll();
  }

  /** Pin without TTL tracking — the fallback when no PinExpiryManager exists. */
  async function pinWithoutExpiry(sessionId: string): Promise<ApplyPinResult> {
    const ok = await pinSessionById(sessionId, 'internal-api:legacy-untracked');
    return ok ? { pinned: true } : { pinned: false, reason: 'PIN_LIMIT_REACHED' };
  }

  /** ISO deadline for a session's API pin, when tracked. */
  function apiPinDeadline(sessionId: string): string | undefined {
    const ms = pinExpiry?.getPinnedUntil(sessionId);
    return ms ? new Date(ms).toISOString() : undefined;
  }

  function currentRunModel(entry: RegistryEntry): string | undefined {
    if (entry.sdkType !== 'pi') return entry.model;
    const currentModel = multiSessionManager.getAgentSession(entry.path)?.model;
    return currentModel ? `${currentModel.provider}/${currentModel.id}` : entry.model;
  }

  /**
   * Operator execution policy for an existing session: blocked Pi providers,
   * and (contract 1.46.0) any Claude session whose prompts would not run on
   * the Claude Agent SDK backend.
   */
  function executionPolicyError(entry: RegistryEntry): ExecutionPolicyError | undefined {
    if (entry.sdkType === 'claude') {
      const backend = claudeService.executionBackend(entry);
      return backend === 'sdk-subscription' ? undefined : new ClaudeBackendNotAllowedError(backend);
    }
    if (entry.sdkType !== 'pi') return undefined;
    const provider = blockedPiProvider(currentRunModel(entry), blockedPiProviders);
    return provider ? new PiProviderNotAllowedError(provider) : undefined;
  }

  function sendExecutionPolicyError(res: ServerResponse, error: ExecutionPolicyError): void {
    sendJson(res, 403, enrichedErrorBody(error.code, error.message));
  }

  function withPiModelLock<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    return typeof piService.withSessionModelLock === 'function'
      ? piService.withSessionModelLock(sessionId, operation)
      : operation();
  }

  /**
   * Contract 1.33.0: model binding durability across rehydration. A session
   * unloaded between create and dispatch rehydrates on the runtime default —
   * the SDK restores history bindings only for sessions that already have
   * messages — so re-apply the registry binding before the turn runs. Returns
   * the post-bind served model; `rebound` is true only when a re-apply
   * happened. Loud-fails instead of ever running on an unintended model.
   */
  async function ensurePiModelBinding(
    sessionId: string,
    entry: RegistryEntry,
    agentSession: { model?: { provider: string; id: string } | null; thinkingLevel?: string; setThinkingLevel?: (level: never) => void },
  ): Promise<{ servedModel: string | undefined; rebound: boolean; thinkingLevel: string | undefined }> {
    const liveModel = agentSession.model ? `${agentSession.model.provider}/${agentSession.model.id}` : undefined;
    if (!entry.model) return { servedModel: liveModel, rebound: false, thinkingLevel: undefined };
    if (liveModel === entry.model) return { servedModel: liveModel, rebound: false, thinkingLevel: undefined };
    // Provider policy first: a stored binding for a now-blocked provider must
    // fail with PROVIDER_NOT_ALLOWED, never be applied.
    assertResolvedPiModelAllowed(entry.model, blockedPiProviders);
    const resolvedRequest = await resolvePiModelSelector(entry.model);
    if ('error' in resolvedRequest) {
      throw new PiModelBindingError(entry.model, liveModel);
    }
    try {
      await piService.setModel(sessionId, resolvedRequest.selector);
    } catch (error) {
      throw new PiModelBindingError(entry.model, liveModel, error);
    }
    let appliedLevel: string | undefined;
    if (entry.thinkingLevel && agentSession.thinkingLevel !== entry.thinkingLevel) {
      // The SDK parameter is the ThinkingLevel union; the value came from the
      // registry (validated at set_thinking_level time) and is re-clamped by
      // the SDK itself, so the never-cast is call-shape only.
      (agentSession.setThinkingLevel as unknown as ((level: string) => void) | undefined)?.(entry.thinkingLevel);
      appliedLevel = agentSession.thinkingLevel ?? entry.thinkingLevel;
    }
    const reboundModel = agentSession.model
      ? `${agentSession.model.provider}/${agentSession.model.id}`
      : resolvedRequest.selector;
    return { servedModel: reboundModel, rebound: true, thinkingLevel: appliedLevel };
  }

  function acquirePiModelLock(sessionId: string): Promise<() => void> {
    return typeof piService.acquireSessionModelLock === 'function'
      ? piService.acquireSessionModelLock(sessionId)
      : Promise.resolve(() => undefined);
  }

  function modelSelectorForEntry(entry: RegistryEntry): string | undefined {
    return entry.sdkType === 'claude' && entry.claudeProfileId
      ? `profile:${entry.claudeProfileId}`
      : undefined;
  }

  /** Contract 1.64.0 (census Q1): the runtime-native id for a registry entry,
   *  when the runtime has reported one. Claude: the registry's
   *  `nativeSessionId` marker (written the moment the CLI confirms its id —
   *  the minted claudeSessionId placeholder is never surfaced). Antigravity:
   *  the agy conversation id (known from the init event). OpenCode: the
   *  server-side session id (native from creation). Pi list items expose
   *  none — a pi entry's own id IS its session id, and detail surfaces the
   *  loaded agent session's id when resident. */
  function nativeSessionIdForEntry(entry: RegistryEntry): string | undefined {
    if (entry.nativeSessionId) return entry.nativeSessionId;
    if (entry.sdkType === 'antigravity') return entry.antigravityConversationId;
    if (entry.sdkType === 'opencode') return entry.opencodeSessionId;
    return undefined;
  }

  function commandCodeSessionInfo(record: CommandCodeInternalSessionRecord): SessionInfo {
    return {
      sessionId: record.sessionId,
      sessionPath: record.sessionId,
      runtime: 'commandcode',
      executionInstanceId: record.executionInstanceId,
      cwd: record.cwd,
      model: record.modelSelector,
      modelSelector: record.modelSelector,
      effort: record.effort,
      defaultEffort: record.defaultEffort,
      status: record.state === 'running' ? 'running' : record.state === 'failed' || record.state === 'aborted' ? 'error' : 'idle',
      messageCount: record.messageCount,
      firstMessage: record.firstMessage,
      createdAt: record.createdAt,
      lastActivity: record.updatedAt,
      // Contract 1.64.0: runtime-native id when the cmdc runtime reported one.
      ...(record.nativeSessionId ? { nativeSessionId: record.nativeSessionId } : {}),
    };
  }

  async function commandCodeSessionDetail(record: CommandCodeInternalSessionRecord): Promise<SessionDetail> {
    await runReceipts.init();
    // Contract 1.65.0: the class lives on the registry row stamped at create —
    // the service record never carries it. Best-effort: an unreadable
    // registry simply means no class echo.
    let commandCodeSessionClass: 'validation' | undefined;
    try {
      commandCodeSessionClass = (await sessionRegistry.get(record.sessionId))?.sessionClass;
    } catch { /* non-fatal */ }
    await runReceipts.init();
    const latest = runReceipts.listBySession(record.sessionId)
      .sort((a, b) => Date.parse(b.terminalAt ?? b.acceptedAt) - Date.parse(a.terminalAt ?? a.acceptedAt))[0];
    // C3a (contract 1.58.0): Command Code sessions publish under their session
    // id, so the id alias is the only broker key to resolve.
    let latestCompletion: SessionDetail['latestCompletion'];
    try {
      latestCompletion = sessionCompletionRegistry.latestFor([record.sessionId]);
    } catch { /* non-fatal */ }
    return {
      ...commandCodeSessionInfo(record),
      backendMode: 'subprocess',
      nativeSessionId: record.nativeSessionId,
      status: record.state === 'running' ? 'running' : record.state === 'failed' || record.state === 'aborted' ? 'error' : 'idle',
      ...(commandCodeSessionClass ? { sessionClass: commandCodeSessionClass } : {}),
      ...(latest?.tokenUsage ? { tokenUsage: latest.tokenUsage } : {}),
      ...(latestCompletion ? { latestCompletion } : {}),
    };
  }

  /**
   * Round-2 §1 (contract 1.26.0): restore bare model ids that worked before
   * 1.25.0 without weakening honesty. A bare id that matches exactly one
   * advertised, unblocked Pi model resolves to its qualified selector; an
   * ambiguous one is rejected with every candidate listed so the caller can
   * disambiguate; unknown ids pass through to setModel for its canonical error.
   */
  async function resolvePiModelSelector(requested: string): Promise<{ selector: string } | { error: string }> {
    if (requested.includes('/')) return { selector: requested };
    let models: Array<{ id: string; provider: string }> = [];
    try {
      // Structural subset of the SDK Model type: bare-id matching needs only
      // the advertised provider/id pair.
      const available = (await piService.getAvailableModels?.()) as unknown;
      models = Array.isArray(available) ? (available as Array<{ id: string; provider: string }>) : [];
    } catch {
      // Catalogue unreadable — fall through and let setModel produce its error.
      return { selector: requested };
    }
    const blocked = new Set(blockedPiProviders.map((p) => p.toLowerCase()));
    const candidates = models.filter(
      (m) => m.id === requested && m.provider && !blocked.has(m.provider.toLowerCase()),
    );
    if (candidates.length === 0) return { selector: requested };
    if (candidates.length === 1) return { selector: `${candidates[0].provider}/${candidates[0].id}` };
    const qualified = candidates.map((m) => `${m.provider}/${m.id}`).join(', ');
    return {
      error: `Bare model id '${requested}' is ambiguous: it matches ${candidates.length} advertised models (${qualified}). Use the exact 'provider/model' selector from GET /api/v1/models.`,
    };
  }

  async function cleanupRejectedCreatedSession(sessionId: string): Promise<void> {
    if (await commandCodeService?.getSession(sessionId)) {
      await commandCodeService?.deleteSession(sessionId);
      return;
    }
    const entry = await getNonCommandCodeRegistryEntry(sessionId);
    if (!entry) return;
    if (entry.sdkType === 'claude') claudeService.abort(sessionId);
    if (entry.sdkType === 'opencode') opencodeService.disposeSession(sessionId);
    if (entry.sdkType === 'antigravity') antigravityService.disposeSession(sessionId);
    if (entry.sdkType === 'devin') devinService?.disposeSession(sessionId);
    if (entry.sdkType === 'pi') await multiSessionManager.disposeLoadedSession(entry.path);
    await deleteSessionFiles(entry);
    await sessionRegistry.delete(sessionId);
  }

  function evidenceStatus(entry: RegistryEntry): SessionInfo['status'] {
    try {
      const running = entry.sdkType === 'pi'
        // C2 correction 01: the one liveness predicate — busy/streaming status,
        // SDK streaming truth (extension/browser turns), or compaction — as
        // busy truth for polling parents (detail.busy, the sessions list, and
        // watch settlement all derive from this).
        ? piLiveness(entry).busy
        : entry.sdkType === 'claude'
          ? claudeService.isRunning(entry.id)
          : entry.sdkType === 'opencode'
            ? opencodeService.isRunning(entry.id)
            : entry.sdkType === 'devin'
              ? (devinService?.isRunning(entry.id) ?? false)
              : antigravityService.isRunning(entry.id);
      return running ? 'running' : entry.status;
    } catch {
      return entry.status;
    }
  }

  /** Bounded-bundle projection: drop §5 top-level mirrors, keep raw evidence. */
  function compactReceiptForEvidenceBundle(receipt: RunReceipt): RunReceipt {
    const rest = { ...receipt };
    delete (rest as Partial<RunReceipt>).cessation;
    delete (rest as Partial<RunReceipt>).workState;
    // Contract 1.47.0: the bounded bundle stays payload-free; the reply text
    // is read from GET /runs/:runId.
    delete (rest as Partial<RunReceipt>).finalText;
    delete (rest as Partial<RunReceipt>).finalTextTruncated;
    return rest;
  }

  /** §2: one authoritative answer to "is this session protected, and until when?" */
  function retentionProtection(sessionId: string): NonNullable<SessionDetail['retention']> {
    const now = Date.now();
    const leases = (pinExpiry?.listLeases(sessionId) ?? [])
      .filter((lease) => lease.pinnedUntil > now)
      .map((lease) => ({
        leaseId: lease.leaseId,
        mode: (lease.mode ?? 'resident') as 'durable' | 'resident',
        expiresAt: new Date(lease.pinnedUntil).toISOString(),
      }));
    const latestExpiryAt = leases.map((l) => l.expiresAt).sort().at(-1);
    return {
      protected: leases.length > 0,
      leases,
      ...(latestExpiryAt ? { latestExpiryAt } : {}),
    };
  }

  /** §2/§6: live status + busy flag + authoritative retention on every session detail. */
  function finalizeSessionDetail(detail: SessionDetail, entry: RegistryEntry): SessionDetail {
    const liveStatus = evidenceStatus(entry);
    if (liveStatus === 'running' || detail.status === undefined || detail.status === 'idle') {
      detail.status = liveStatus === 'running' ? 'running' : (detail.status ?? liveStatus);
    }
    detail.busy = liveStatus === 'running';
    // Contract 1.73.0: say when a Pi session is busy only because it is
    // compacting. It has no live turn then (agent_end already fired), so a
    // parent should not wait for one. Absent otherwise. Never fatal.
    if (entry.sdkType === 'pi') {
      try {
        if (piLiveness(entry).compacting) detail.compacting = true;
      } catch { /* non-fatal */ }
    }
    detail.retention = retentionProtection(entry.id);
    // Contract 1.47.0 (Amendment 1): per-session Agent OS capture opt-in.
    if (entry.agentOsCapture === 'enabled' || entry.agentOsCapture === 'disabled') {
      detail.agentOsCapture = entry.agentOsCapture;
    }
    // Contract 1.65.0 (command-centre step 1k): additive class echo on the
    // detail; absence = not validation ("child" stays reader-derived).
    if (entry.sessionClass === 'validation') {
      detail.sessionClass = 'validation';
    }
    // C3a (contract 1.58.0): latest completion (or parse error) captured for
    // this session, from a run receipt or a receipt-less session turn.
    // Aliases cover the broker key (Pi publishes under the session path) and
    // the registry id. Never fatal.
    try {
      const latestCompletion = sessionCompletionRegistry.latestFor([entry.id, entry.path]);
      if (latestCompletion) detail.latestCompletion = latestCompletion;
    } catch { /* non-fatal */ }
    return detail;
  }

  function evidenceRetention(sessionId: string): SessionEvidenceResponse['retention'] {
    const now = Date.now();
    const leases = (pinExpiry?.listLeases(sessionId) ?? []).filter((lease) => lease.pinnedUntil > now);
    const expiries = leases.map((lease) => lease.pinnedUntil);
    return {
      durableLeaseCount: leases.filter((lease) => (lease.mode ?? 'resident') === 'durable').length,
      residentLeaseCount: leases.filter((lease) => (lease.mode ?? 'resident') === 'resident').length,
      ...(expiries.length ? { latestExpiryAt: new Date(Math.max(...expiries)).toISOString() } : {}),
    };
  }

  function evidenceResidency(entry: RegistryEntry): SessionEvidenceResponse['residency'] {
    const observedAt = new Date().toISOString();
    try {
      const materialized = entry.sdkType === 'pi'
        ? multiSessionManager.hasSession(entry.path)
        : entry.sdkType === 'claude'
          ? claudeService.hasSession(entry.id)
          : entry.sdkType === 'opencode'
            ? opencodeService.hasSession(entry.id)
            : antigravityService.hasSession(entry.id);
      return { state: materialized ? 'materialized' : 'not_materialized', observedAt };
    } catch {
      return { state: 'unknown', observedAt };
    }
  }

  async function evidenceBackendMode(entry: RegistryEntry): Promise<SessionDetail['backendMode']> {
    if (entry.sdkType === 'pi') return 'native';
    if (entry.sdkType === 'opencode') return 'server';
    if (entry.sdkType === 'antigravity') return 'subprocess';
    try {
      return await claudeService.getBackendMode();
    } catch {
      return entry.claudeProfileBackend === 'sdk-subscription'
        ? 'sdk'
        : entry.claudeProfileBackend === 'cli-direct'
          ? 'direct'
          : entry.claudeProfileBackend === 'channel'
            ? 'channel'
            : undefined;
    }
  }

  function evidenceSources(entry: RegistryEntry): SessionEvidenceResponse['sources'] {
    const runtime: Record<string, string> = {};
    let journalUnit = 'pi-web-ui';
    if (entry.sdkType === 'pi') {
      runtime.sessionPath = entry.path;
      runtime.sessionDirectory = entry.path.endsWith('.jsonl') ? path.dirname(entry.path) : entry.path;
      runtime.workerCommand = 'ps aux | grep "pi --mode rpc"';
    } else if (entry.sdkType === 'claude') {
      const nativePath = entry.cwd && entry.claudeSessionId
        ? path.join(
            os.homedir(),
            '.claude',
            'projects',
            `-${entry.cwd.split(path.sep).join('-').replace(/^-/, '')}`,
            `${entry.claudeSessionId}.jsonl`,
          )
        : undefined;
      runtime.replayPath = entry.path;
      if (entry.claudeSessionId) runtime.claudeSessionId = entry.claudeSessionId;
      if (nativePath) runtime.nativeSessionPath = nativePath;
    } else if (entry.sdkType === 'opencode') {
      journalUnit = 'opencode-serve';
      if (entry.opencodeSessionId) runtime.opencodeSessionId = entry.opencodeSessionId;
      runtime.transcriptSource = 'OpenCode runtime/message APIs';
      runtime.goalEngineStateDir = path.join(os.homedir(), '.opencode', 'goal-engine');
    } else {
      runtime.sessionJsonl = path.join(deps.antigravitySessionDir ?? config.antigravitySessionDir, `${entry.id}.jsonl`);
      if (entry.antigravityConversationId) {
        runtime.conversationId = entry.antigravityConversationId;
        runtime.conversationDb = path.join(
          os.homedir(),
          '.gemini',
          'antigravity-cli',
          'conversations',
          `${entry.antigravityConversationId}.db`,
        );
      }
      runtime.agyLogs = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'log', 'cli-*.log');
    }

    return {
      registryPath: config.sessionRegistryPath,
      runtime,
      commands: [
        `npm run debug:where -- --registry ${shellQuote(config.sessionRegistryPath)} ${shellQuote(entry.id)}`,
        `sudo journalctl -u ${journalUnit} --since '15 minutes ago' --no-pager | grep -F -- ${shellQuote(`sid=${entry.id}`)}`,
      ],
    };
  }

  function evidenceLinks(sessionId: string): SessionEvidenceResponse['links'] {
    const encoded = encodeURIComponent(sessionId);
    return {
      info: `/api/v1/sessions/${encoded}/info`,
      diagnostics: `/api/v1/sessions/${encoded}/diagnostics`,
      transcript: `/api/v1/sessions/${encoded}/transcript`,
      screen: `/api/v1/sessions/${encoded}/transcript?view=screen`,
      history: `/api/v1/sessions/${encoded}/history`,
    };
  }

  function duplicatePromptResponse(
    sessionId: string,
    receipt: RunReceipt,
    detached: boolean,
  ): DuplicatePromptResponse {
    return {
      sessionId,
      runId: receipt.runId,
      duplicate: true,
      receipt,
      ...(detached ? { detached: true } : {}),
    } satisfies DuplicatePromptResponse;
  }

  /** Merge an ApplyPinResult into the pin fields of a response object. */
  function pinResponseFields(result: ApplyPinResult): {
    pinned: boolean;
    pinnedUntil?: string;
    pinReason?: 'PIN_LIMIT_REACHED';
    retentionLeaseId?: string;
    retentionMode?: 'durable' | 'resident';
  } {
    return {
      pinned: result.pinned,
      pinnedUntil: result.retentionMode !== 'durable' && result.pinnedUntil !== undefined
        ? new Date(result.pinnedUntil).toISOString()
        : undefined,
      pinReason: result.reason,
      retentionLeaseId: result.retentionLeaseId,
      retentionMode: result.retentionMode,
    };
  }

  async function handleCreateSession(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const raw = await readJsonBody<unknown>(req);
    const parsed = createSessionBodySchema.safeParse(raw);
    if (!parsed.success) {
      sendJson(res, 400, {
        error: parsed.error.issues[0]?.message ?? 'Invalid request body',
        code: ErrorCode.INVALID_REQUEST,
        details: parsed.error.issues,
      });
      return;
    }
    const body: CreateSessionRequest = parsed.data as CreateSessionRequest;

    const runtime: SessionRuntime = parsed.data.runtime;
    const cwd = resolveEffectiveCreateCwd(parsed.data.cwd);
    if (runtime === 'pi') {
      try {
        assertPiModelAllowed(body.model, blockedPiProviders);
      } catch (error) {
        if (error instanceof PiProviderNotAllowedError) {
          sendExecutionPolicyError(res, error);
          return;
        }
        throw error;
      }
    }
    // B2: creates grow memory too (R1), so resource pressure and draining refuse
    // them before any runtime work; turn-slot saturation never does.
    try {
      admission.assertCreateAdmissible(runtime);
    } catch (error) {
      if (!(error instanceof AdmissionCapacityError)) throw error;
      sendAdmissionRefusal(res, error);
      return;
    }
    // C4 (contract 1.53.0): dispatch preflight before any runtime work — the
    // effective cwd always (default-on: a missing/unwritable cwd already failed
    // the runtime spawn today, only later and less clearly), plus the caller's
    // declared referenced paths and tools when provided. No session is created
    // and no model token is spent on refusal. Tools resolve on the PATH the
    // target runtime's child will actually see (correction 01).
    const createPreflight = await runDispatchPreflight({
      cwd: resolveEffectiveCreateCwd(parsed.data.cwd),
      paths: body.preflight?.paths,
      tools: body.preflight?.tools,
      pathEnv: runtimeChildPathEnv(runtime),
    });
    if (!createPreflight.ok) {
      sendJson(res, 400, {
        ...enrichedErrorBody(ErrorCode.PREFLIGHT_FAILED, formatPreflightProblem(createPreflight)),
        failures: createPreflight.failures,
      });
      return;
    }
    let base: CreateSessionResponse | null = null;
    let createdPiSessionPath: string | undefined;
    let createdCommandCodeSessionId: string | undefined;

    try {
      switch (runtime) {
        case 'commandcode': {
          if (!commandCodeService) {
            sendJson(res, 503, enrichedErrorBody(ErrorCode.RUNTIME_UNAVAILABLE, 'Command Code runtime is not configured'));
            return;
          }
          // Session creation can be called directly by focused route users as
          // well as through the booted server. Initialise here too so the
          // catalogue gate is never evaluated on its pre-discovery default state.
          await commandCodeService.init();
          if (!commandCodeService.isEnabled() || !commandCodeService.isAvailable()) {
            const health = commandCodeService.getHealth();
            const code = health.status === 'executable_missing'
              ? ErrorCode.COMMANDCODE_CLI_MISSING
              : ErrorCode.COMMANDCODE_MODEL_UNAVAILABLE;
            sendJson(res, 503, enrichedErrorBody(code, `Command Code runtime is ${health.status}`));
            return;
          }
          if (!body.model) {
            sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'Command Code requires a model id'));
            return;
          }
          const created = await commandCodeService.createSession({
            cwd,
            model: body.model,
            effort: body.effort,
          });
          createdCommandCodeSessionId = created.sessionId;
          base = {
            sessionId: created.sessionId,
            sessionPath: created.sessionId,
            runtime: 'commandcode',
            model: created.modelSelector,
            modelSelector: created.modelSelector,
            effort: created.effort,
            defaultEffort: created.defaultEffort,
            executionInstanceId: created.executionInstanceId,
            cwd: created.cwd,
            createdAt: created.createdAt,
          };
          break;
        }
        case 'claude': {
          const explicitProfileId = (body as { profileId?: string }).profileId;
          if (body.model?.startsWith('profile:')
            && explicitProfileId
            && body.model.slice('profile:'.length) !== explicitProfileId) {
            sendJson(res, 400, {
              error: 'model profile selector and profileId must identify the same Claude profile',
              code: ErrorCode.INVALID_REQUEST,
            });
            return;
          }
          if (!(await claudeService.isAvailable())) {
            sendJson(res, 503, enrichedErrorBody(ErrorCode.RUNTIME_UNAVAILABLE, 'Claude runtime is not available'));
            return;
          }
          // Support profile selection via model="profile:<id>" or explicit profileId
          let profileId: string | undefined = explicitProfileId;
          let model: string | undefined = body.model || 'sonnet';
          if (model.startsWith('profile:')) {
            profileId = model.slice('profile:'.length);
            model = undefined; // the profile determines the model
          }
          let sessionId: string;
          try {
            ({ sessionId } = await claudeService.createSession(cwd, model || 'sonnet', body.thinkingLevel, profileId, { requireBackend: 'sdk-subscription' }));
          } catch (error) {
            if (error instanceof ClaudeBackendNotAllowedError) {
              sendExecutionPolicyError(res, error);
              return;
            }
            if (error instanceof ClaudeModelNotRecognisedError) {
              sendJson(res, 400, enrichedErrorBody(error.code, error.message));
              return;
            }
            throw error;
          }
          // Contract 1.46.0: verify the concrete binding is SDK-backed; a
          // session that bound anywhere else is discarded, never returned.
          const resolvedEntry = await getNonCommandCodeRegistryEntry(sessionId);
          const createdBackend = resolvedEntry ? claudeService.executionBackend(resolvedEntry) : 'direct';
          if (createdBackend !== 'sdk-subscription') {
            await cleanupRejectedCreatedSession(sessionId);
            sendExecutionPolicyError(res, new ClaudeBackendNotAllowedError(createdBackend, 'created session did not bind to the SDK backend'));
            return;
          }
          if (profileId !== undefined) {
            if (!resolvedEntry
              || resolvedEntry.sdkType !== 'claude'
              || resolvedEntry.claudeProfileId !== profileId
              || !resolvedEntry.claudeProfileBackend
              || !resolvedEntry.claudeProviderId) {
              await cleanupRejectedCreatedSession(sessionId);
              throw new Error(`Explicit Claude profile '${profileId}' did not resolve to the requested concrete session binding.`);
            }
          }
          base = {
            sessionId,
            sessionPath: sessionId,
            runtime: 'claude',
            model: profileId !== undefined ? `profile:${profileId}` : (body.model || 'sonnet'),
            resolvedModel: profileId !== undefined ? `profile:${profileId}` : (body.model || 'sonnet'),
            modelBinding: {
              ...(body.model ? { requested: body.model } : {}),
              resolved: profileId !== undefined ? `profile:${profileId}` : (body.model || 'sonnet'),
              fallbackApplied: !body.model,
            },
            ...(profileId !== undefined ? { modelSelector: `profile:${profileId}`, executionInstanceId: profileId } : {}),
            cwd,
            createdAt: new Date().toISOString(),
          };
          break;
        }

        case 'opencode': {
          if (!opencodeService.isEnabled()) {
            sendJson(res, 503, enrichedErrorBody(ErrorCode.RUNTIME_UNAVAILABLE, 'OpenCode runtime is disabled (OPENCODE_ENABLED=false)'));
            return;
          }
          if (!(await opencodeService.isAvailable())) {
            sendJson(res, 503, enrichedErrorBody(ErrorCode.RUNTIME_UNAVAILABLE, 'OpenCode runtime is not available'));
            return;
          }
          const { sessionId } = await opencodeService.createSession(cwd);
          if (body.model) {
            // §1 honesty: a refused/unresolvable model must fail loudly, never
            // leave the session on an unrequested default.
            try {
              await opencodeService.setModel?.(sessionId, body.model);
            } catch (error) {
              await cleanupRejectedCreatedSession(sessionId);
              sendJson(res, 422, enrichedErrorBody(
                ErrorCode.MODEL_NOT_APPLIED,
                `Requested model '${body.model}' was not applied to the created session${error instanceof Error ? `: ${error.message}` : ''}`,
              ));
              return;
            }
          }
          if (body.thinkingLevel) {
            await opencodeService.setThinkingLevel(sessionId, body.thinkingLevel);
          }
          base = {
            sessionId,
            sessionPath: sessionId,
            runtime: 'opencode',
            model: body.model,
            cwd,
            createdAt: new Date().toISOString(),
          };
          break;
        }

        case 'antigravity': {
          if (!(await antigravityService.isAvailable())) {
            sendJson(res, 503, enrichedErrorBody(ErrorCode.RUNTIME_UNAVAILABLE, 'Antigravity runtime is not available'));
            return;
          }
          const { sessionId } = await antigravityService.createSession(cwd, body.model);
          base = {
            sessionId,
            sessionPath: sessionId,
            runtime: 'antigravity',
            model: body.model,
            cwd,
            createdAt: new Date().toISOString(),
          };
          break;
        }

        case 'devin': {
          // Feature-gated like commandcode: a disabled or unavailable Devin
          // refuses honestly (never substituted).
          if (!devinService) {
            sendJson(res, 503, enrichedErrorBody(ErrorCode.RUNTIME_UNAVAILABLE, 'Devin runtime is not configured'));
            return;
          }
          if (!(await devinService.isAvailable())) {
            sendJson(res, 503, enrichedErrorBody(ErrorCode.RUNTIME_UNAVAILABLE, 'Devin runtime is disabled or unavailable'));
            return;
          }
          // Lane D3: create honours the requested thinking level (sibling-model
          // swap, plan D4) and accepts a family base id. An unavailable level is
          // a 400 naming the available levels — never a substituted default.
          // An axis-less model creates unchanged with a thinkingLevelNote.
          const devinCatalogue = ((await devinService.getAvailableModels?.().catch(() => [])) ?? []) as DevinModelEntry[];
          const devinResolution = resolveDevinCreateModel(body.model, body.thinkingLevel, devinCatalogue, config.devinDefaultModel);
          if (!devinResolution.ok) {
            sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, devinResolution.reason));
            return;
          }
          const { sessionId } = await devinService.createSession(cwd, devinResolution.modelId);
          base = {
            sessionId,
            sessionPath: sessionId,
            runtime: 'devin',
            model: devinResolution.modelId,
            cwd,
            createdAt: new Date().toISOString(),
            ...(devinResolution.noLevelAxis
              ? { thinkingLevelNote: `model '${devinResolution.modelId}' has no thinking-level axis; created unchanged (requested level '${body.thinkingLevel}' is not applicable)` }
              : {}),
          };
          break;
        }

        case 'pi': {
          const status = await multiSessionManager.createAndSubscribe(internalClientId, cwd);
          createdPiSessionPath = status.sessionPath;
          await sessionRegistry.upsert({
            id: status.sessionId,
            sdkType: 'pi',
            path: status.sessionPath,
            cwd,
            firstMessage: '',
            messageCount: 0,
            status: 'idle',
          });
          let resolvedPiModel: string | undefined;
          let createThinkingLevel: string | null | undefined;
          // The exact selector applied via setModel — bare ids resolve before
          // this point, so fallback detection compares like-for-like.
          let appliedPiSelector: string | undefined;
          try {
            if (body.model) {
              // §1 honesty: an explicit model that cannot be applied must fail
              // loudly here — never silently inherit the previous/default binding.
              // Round-2 §1 (contract 1.26.0): bare ids resolve against the live
              // catalogue first; ambiguous ids are refused with candidates.
              const resolvedRequest = await resolvePiModelSelector(body.model);
              if ('error' in resolvedRequest) {
                await cleanupRejectedCreatedSession(status.sessionId);
                sendJson(res, 422, enrichedErrorBody(ErrorCode.MODEL_NOT_APPLIED, resolvedRequest.error));
                return;
              }
              appliedPiSelector = resolvedRequest.selector;
              await piService.setModel(status.sessionId, resolvedRequest.selector);
            }
            const effectiveModel = multiSessionManager.getAgentSession(status.sessionPath)?.model;
            assertResolvedPiModelAllowed(
              effectiveModel ? `${effectiveModel.provider}/${effectiveModel.id}` : body.model,
              blockedPiProviders,
            );
            resolvedPiModel = effectiveModel ? `${effectiveModel.provider}/${effectiveModel.id}` : undefined;
          } catch (error) {
            if (error instanceof PiProviderNotAllowedError) {
              await multiSessionManager.disposeLoadedSession(status.sessionPath);
              await deleteSessionFiles({ sdkType: 'pi', path: status.sessionPath, id: status.sessionId });
              await sessionRegistry.delete(status.sessionId);
              sendExecutionPolicyError(res, error);
              return;
            }
            await cleanupRejectedCreatedSession(status.sessionId);
            sendJson(res, 422, enrichedErrorBody(
              ErrorCode.MODEL_NOT_APPLIED,
              `Requested model '${body.model}' was not applied to the created session${error instanceof Error ? `: ${error.message}` : ''}`,
            ));
            return;
          }
          if (body.model && !resolvedPiModel) {
            await cleanupRejectedCreatedSession(status.sessionId);
            sendJson(res, 422, enrichedErrorBody(
              ErrorCode.MODEL_NOT_APPLIED,
              `Requested model '${body.model}' could not be confirmed as bound; refusing to fall back silently`,
            ));
            return;
          }
          if (body.thinkingLevel) {
            const agentSession = multiSessionManager.getAgentSession(status.sessionPath);
            if (!agentSession) {
              throw new Error('Pi session not loaded');
            }
            agentSession.setThinkingLevel(body.thinkingLevel);
            // Contract 1.45.0 (S5): echo the ACTUAL post-clamp level. A model
            // that does not support the requested effort can end with no
            // active level; the response then says so instead of staying
            // silent while the request value is persisted.
            createThinkingLevel = agentSession.thinkingLevel ?? null;
          }
          // Contract 1.33.0: persist the binding so dispatch-time rehydration
          // can restore it. Without this the create-time setModel lives only
          // in the (evictable) in-memory session and a later dispatch silently
          // runs on the runtime default. Fail-closed: an unpersistable binding
          // must not survive as a silently-driftable session.
          try {
            await sessionRegistry.patchSessionMeta(status.sessionId, {
              model: appliedPiSelector ?? resolvedPiModel,
              ...(body.thinkingLevel ? { thinkingLevel: body.thinkingLevel } : {}),
            });
          } catch (error) {
            await cleanupRejectedCreatedSession(status.sessionId);
            sendJson(res, 500, enrichedErrorBody(
              ErrorCode.INTERNAL_ERROR,
              `Session created but the model binding could not be persisted; session discarded (${error instanceof Error ? error.message : String(error)})`,
            ));
            return;
          }
          base = {
            sessionId: status.sessionId,
            sessionPath: status.sessionPath,
            runtime: 'pi',
            model: resolvedPiModel ?? body.model,
            ...(body.thinkingLevel
              ? {
                  thinkingLevel: createThinkingLevel ?? null,
                  ...(createThinkingLevel
                    ? {}
                    : { thinkingLevelNote: `model '${resolvedPiModel ?? body.model}' reported no active thinking level after the requested '${body.thinkingLevel}' (effort not supported)` }),
                }
              : {}),
            ...(resolvedPiModel ? { resolvedModel: resolvedPiModel } : {}),
            ...(resolvedPiModel ? {
              modelBinding: {
                ...(body.model ? { requested: body.model } : {}),
                resolved: resolvedPiModel,
                fallbackApplied: !body.model || !appliedPiSelector || resolvedPiModel !== appliedPiSelector,
              },
            } : {}),
            cwd,
            createdAt: new Date().toISOString(),
          };
          break;
        }

        default: {
          // Unreachable: createSessionBodySchema restricts runtime to the four
          // supported values. Kept as defense in depth so a future bypass can
          // never silently create a Pi session for an unknown runtime.
          sendJson(res, 400, { error: `Unsupported runtime: ${runtime}`, code: ErrorCode.INVALID_REQUEST });
          return;
        }
      }

      if (!base) {
        sendJson(res, 500, { error: 'Failed to create session', code: ErrorCode.SESSION_CREATE_FAILED });
        return;
      }

      // Contract 1.30.0 origin provenance: mark Internal-API-created sessions
      // so the list response can report source 'internal-api'. Best-effort —
      // a tagging failure must never fail the creation itself.
      // Contract 1.65.0 (command-centre step 1k): resolve the class ONCE here —
      // caller-declared "validation" or the server's own validation marker.
      const sessionClass = resolveCreateSessionClass(body.sessionClass);
      try {
        await sessionRegistry.upsert({
          id: base.sessionId,
          sdkType: base.runtime as SdkType,
          cwd: base.cwd,
          origin: 'internal-api',
          // Contract 1.47.0 (Amendment 1): stored only when the caller set it.
          ...(body.agentOsCapture ? { agentOsCapture: body.agentOsCapture } : {}),
          ...(sessionClass ? { sessionClass } : {}),
        });
        if (body.agentOsCapture) base.agentOsCapture = body.agentOsCapture;
        if (sessionClass) base.sessionClass = sessionClass;
      } catch (originError) {
        logger.warn('Failed to tag session origin:', originError);
      }

      // Contract 1.34.0 child surfacing, extended by 1.54.0 (C5) and 1.63.0
      // (step 1i.2 B): link the child to its parent. Sources in strict order:
      // X-Parent-Session header, body parentSessionId (native-marked values
      // persist as declared), in-flight bash correlation, and finally
      // peer-credential caller resolution (see linkChildFromRequest).
      const link = await linkChildFromRequest(req, {
        sessionId: base.sessionId,
        sessionPath: base.sessionPath,
        runtime: base.runtime,
        model: base.model,
        modelSelector: base.modelSelector,
        resolvedModel: base.resolvedModel,
        cwd: base.cwd,
      }, body.parentSessionId, body.parentKind);
      if (link) {
        (base as unknown as Record<string, unknown>).parentSessionId = link.parentSessionId;
        (base as unknown as Record<string, unknown>).parentSource = link.parentSource;
      }

      // Required source-owned retention is atomic from the caller's perspective:
      // if the guarantee cannot be persisted/applied, remove the unused session.
      if (body.retention) {
        if (!pinExpiry) {
          await cleanupRejectedCreatedSession(base.sessionId);
          sendJson(res, 503, { error: 'Durable retention storage is unavailable', code: ErrorCode.RETENTION_STORE_UNAVAILABLE });
          return;
        }
        try {
          const result = await pinExpiry.acquireLease(base.sessionId, {
            ttlSeconds: body.retention.ttlSeconds,
            sessionPath: base.sessionPath,
            runtime: base.runtime,
            mode: body.retention.mode,
            ownerId: body.retention.ownerId,
            label: body.retention.label,
          });
          if (!result.retentionLeaseId) {
            await cleanupRejectedCreatedSession(base.sessionId);
            sendJson(res, 409, {
              error: 'Required resident retention capacity is unavailable',
              code: ErrorCode.RETENTION_RESIDENT_CAPACITY_EXHAUSTED,
            });
            return;
          }
          Object.assign(base, pinResponseFields(result), {
            retention: {
              leaseId: result.retentionLeaseId,
              mode: body.retention.mode,
              ownerId: body.retention.ownerId,
              expiresAt: new Date(result.pinnedUntil as number).toISOString(),
            },
          });
        } catch (error) {
          await cleanupRejectedCreatedSession(base.sessionId);
          sendJson(res, 503, {
            error: error instanceof Error ? error.message : 'Retention store unavailable',
            code: ErrorCode.RETENTION_STORE_UNAVAILABLE,
          });
          return;
        }
      } else if (body.pin) {
        // Legacy pin remains additive/backward compatible, now represented by
        // its own API claim rather than the Web UI's human pin slot.
        const result = pinExpiry
          ? await pinExpiry.applyPin(base.sessionId, {
              ttlSeconds: body.pinTtlSeconds,
              sessionPath: base.sessionPath,
              runtime: base.runtime,
              label: 'internal-api:create',
            })
          : await pinWithoutExpiry(base.sessionId);
        Object.assign(base, pinResponseFields(result));
      }

      // Contract 1.27.0 goal function: create-with-goal. A goal arming failure
      // never fails the create — it is reported honestly in the response.
      if (body.goal) {
        const goalResult = await armGoalAfterCreate(base.sessionId, base.runtime, body.goal);
        (base as unknown as Record<string, unknown>).goal = goalResult;
      }

      sendJson(res, 201, base satisfies CreateSessionResponse);
      onSessionCreated?.(base.sessionId, base.sessionPath, base.runtime);
    } catch (err) {
      if (createdCommandCodeSessionId) await commandCodeService?.deleteSession(createdCommandCodeSessionId).catch(() => undefined);
      if (err instanceof CommandCodeRuntimeError && err.code === 'plan_ineligible') {
        sendJson(res, 400, enrichedErrorBody(ErrorCode.COMMANDCODE_PLAN_INELIGIBLE, err.message));
        return;
      }
      if (err instanceof CommandCodeRuntimeError && err.code === 'effort_unsupported') {
        sendJson(res, 400, enrichedErrorBody(ErrorCode.COMMANDCODE_EFFORT_UNSUPPORTED, err.message));
        return;
      }
      if (err instanceof CommandCodeRuntimeError && err.code === 'permission_denied') {
        sendJson(res, 403, enrichedErrorBody(ErrorCode.INVALID_REQUEST, err.message));
        return;
      }
      logger.errorObject('Failed to create session', err);
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to create session',
        code: ErrorCode.SESSION_CREATE_FAILED,
      });
    } finally {
      // The Internal API is not a human viewer. Its synthetic creation
      // subscription must not keep every Pi session resident indefinitely.
      if (createdPiSessionPath) multiSessionManager.unsubscribeClient(internalClientId, createdPiSessionPath);
    }
  }

  /** Shared parameter parsing for the additive `since` filter (ISO 8601 or
   *  epoch-ms). Returns null on junk so callers can 400 with a precise message. */
  function parseSinceParam(raw: string): number | null {
    if (/^\d+$/.test(raw)) {
      const n = Number(raw);
      return Number.isFinite(n) ? n : null;
    }
    const parsed = Date.parse(raw);
    return Number.isNaN(parsed) ? null : parsed;
  }

  /** Archived flags from the web UI preferences file, keyed by the same
   *  stable v2 identity the browser derives (pi:<uuid> / <runtime>:<path>).
   *  A missing or unreadable prefs file simply means nothing is archived. */
  async function loadArchivedKeyIndex(): Promise<Map<string, boolean>> {
    const index = new Map<string, boolean>();
    try {
      const prefs = await readPreferences(preferencesPath);
      for (const [key, rec] of Object.entries(prefs.sessions)) {
        index.set(key, rec.archived === true);
      }
    } catch {
      // no prefs file → nothing archived
    }
    return index;
  }

  async function handleListSessions(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    try {
      // Contract 1.30.0 additive list ergonomics: server-side filters so
      // consumers no longer need to download and filter the full registry.
      const query = new URL(req.url ?? '/api/v1/sessions', 'http://localhost').searchParams;
      let runtimeFilter: Set<string> | undefined;
      const runtimeParam = query.get('runtime');
      if (runtimeParam !== null) {
        const parts = runtimeParam.split(',').map((s) => s.trim()).filter(Boolean);
        const validRuntimes = ['pi', 'claude', 'opencode', 'antigravity', 'commandcode', 'devin'];
        if (parts.length === 0 || parts.some((p) => !validRuntimes.includes(p))) {
          sendJson(res, 400, { error: `Unsupported runtime filter: ${runtimeParam}. Valid runtimes: ${validRuntimes.join(', ')}`, code: ErrorCode.INVALID_REQUEST });
          return;
        }
        runtimeFilter = new Set(parts);
      }
      let limit: number | undefined;
      const limitParam = query.get('limit');
      if (limitParam !== null) {
        if (!/^\d+$/.test(limitParam) || Number(limitParam) < 1 || Number(limitParam) > 1000) {
          sendJson(res, 400, { error: 'limit must be an integer between 1 and 1000', code: ErrorCode.INVALID_REQUEST });
          return;
        }
        limit = Number(limitParam);
      }
      let since: number | undefined;
      const sinceParam = query.get('since');
      if (sinceParam !== null) {
        const parsed = parseSinceParam(sinceParam);
        if (parsed === null) {
          sendJson(res, 400, { error: 'since must be an ISO 8601 timestamp or epoch milliseconds', code: ErrorCode.INVALID_REQUEST });
          return;
        }
        since = parsed;
      }
      const cwdFilter = query.get('cwd');
      // Contract 1.54.0 (C5): filter by parent lineage. The value is resolved
      // through the registry (id first, then session path) so parents may be
      // addressed either way, matching linkage resolution; an unresolvable
      // value is a 404 rather than a silently empty list.
      const parentParam = query.get('parent');
      let parentFilterId: string | undefined;
      if (parentParam !== null) {
        if (!parentParam.trim()) {
          sendJson(res, 400, { error: 'parent must be a non-empty session id or session path', code: ErrorCode.INVALID_REQUEST });
          return;
        }
        const parentEntry = (await sessionRegistry.get(parentParam)) ?? (await sessionRegistry.getByPath(parentParam));
        if (!parentEntry) {
          // Contract 1.63.0 (step 1i.2 B): a native-declared parent is not a
          // registry session. When children carry the value as their DECLARED
          // parentSessionId (parentSource "declared"), filter by the raw id;
          // any other unresolvable value keeps the 404 (a typo never
          // masquerades as an empty list, and a deleted managed parent's
          // orphaned children do not silently widen the filter).
          const hasDeclaredChildren = (await sessionRegistry.listAll()).some((e) => e.parentSessionId === parentParam && e.parentSource === 'declared');
          if (!hasDeclaredChildren) {
            sendJson(res, 404, enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, `Parent session not found: ${parentParam}`));
            return;
          }
          parentFilterId = parentParam;
        } else {
          parentFilterId = parentEntry.id;
        }
      }

      const [archivedIndex, resolver] = await Promise.all([
        loadArchivedKeyIndex(),
        buildRegistryResolver(sessionRegistry),
      ]);
      const archivedFor = (sessionPath: string): boolean => archivedIndex.get(toV2Key(sessionPath, resolver).key) ?? false;

      const registryAll = await sessionRegistry.listAll();
      const all = registryAll.filter((entry) => entry.sdkType !== 'commandcode');
      // Contract 1.54.0 (C5, correction 01): Command Code records live outside
      // `all` (their runtime surface is the service, not the registry list),
      // but their registry entries carry lineage — join it in below.
      const commandCodeLineage = new Map(
        registryAll
          .filter((entry) => entry.sdkType === 'commandcode' && entry.parentSessionId)
          .map((entry) => [entry.id, entry] as const),
      );
      // Contract 1.65.0: the same command-code registry rows also carry the
      // recorded session class (stamped at create like every other runtime).
      const commandCodeClass = new Map(
        registryAll
          .filter((entry) => entry.sdkType === 'commandcode' && entry.sessionClass === 'validation')
          .map((entry) => [entry.id, entry.sessionClass] as const),
      );
      const sessions: SessionInfo[] = all.map((entry) => {
        // §6: surface live liveness, not stale registry status.
        const liveStatus = evidenceStatus(entry);
        return {
          sessionId: entry.id,
          sessionPath: entry.path,
          runtime: entry.sdkType as SessionRuntime,
          executionInstanceId: resolveExecutionInstanceId(entry),
          cwd: entry.cwd,
          model: entry.model,
          modelSelector: modelSelectorForEntry(entry),
          status: liveStatus,
          busy: liveStatus === 'running',
          messageCount: entry.messageCount,
          firstMessage: entry.firstMessage,
          createdAt: entry.createdAt,
          lastActivity: entry.lastActivity,
          archived: archivedFor(entry.path || entry.id),
          source: entry.origin ?? 'unknown',
          // Contract 1.64.0 (census Q1): the id the runtime's own
          // process/transcript runs under, once reported — an exact join
          // token for supervisors. Absent before the first confirmed turn
          // (a minted placeholder is never surfaced as native).
          ...(nativeSessionIdForEntry(entry) ? { nativeSessionId: nativeSessionIdForEntry(entry) } : {}),
          // Contract 1.65.0 (command-centre step 1k): additive class echo;
          // absence = not validation ("child" is derived from parentSessionId).
          ...(entry.sessionClass === 'validation' ? { sessionClass: 'validation' as const } : {}),
          // Contract 1.54.0 (C5): additive lineage surfacing so callers can
          // count unlinked children (C1's coverage check) without N detail reads.
          ...(entry.parentSessionId ? { parentSessionId: entry.parentSessionId } : {}),
          ...(entry.parentSessionId && entry.parentSource ? { parentSource: entry.parentSource } : {}),
        };
      });
      if (commandCodeService && commandCodeService.isEnabled()) {
        const commandCodeSessions = await commandCodeService.listSessions();
        sessions.push(...commandCodeSessions.map((record: CommandCodeInternalSessionRecord) => {
          const info = commandCodeSessionInfo(record);
          const lineage = commandCodeLineage.get(info.sessionId);
          return {
            ...info,
            archived: archivedFor(info.sessionPath),
            source: 'unknown' as const,
            ...(commandCodeClass.get(info.sessionId) ? { sessionClass: commandCodeClass.get(info.sessionId) } : {}),
            ...(lineage?.parentSessionId ? { parentSessionId: lineage.parentSessionId } : {}),
            ...(lineage?.parentSessionId && lineage.parentSource ? { parentSource: lineage.parentSource } : {}),
          };
        }));
      }

      // Deterministic newest-first ordering, then apply the additive filters.
      sessions.sort((a, b) => Date.parse(b.lastActivity) - Date.parse(a.lastActivity));
      let result = sessions;
      if (runtimeFilter) result = result.filter((s) => runtimeFilter.has(s.runtime));
      if (since !== undefined) {
        result = result.filter((s) => {
          const t = Date.parse(s.lastActivity);
          return Number.isFinite(t) && t >= (since as number);
        });
      }
      if (cwdFilter !== null) result = result.filter((s) => s.cwd === cwdFilter);
      if (parentFilterId !== undefined) result = result.filter((s) => s.parentSessionId === parentFilterId);
      if (limit !== undefined) result = result.slice(0, limit);

      sendJson(res, 200, { sessions: result } satisfies ListSessionsResponse);
    } catch (err) {
      logger.errorObject('Failed to list sessions', err);
      sendJson(res, 500, { error: 'Failed to list sessions', code: ErrorCode.INTERNAL_ERROR });
    }
  }

  /** Contract 1.30.0 (A3): bounded, read-only discovery scan of the NATIVE
   *  direct-CLI session stores (claude / commandcode / opencode / antigravity).
   *  The registry is never mutated; results are only annotated with what the
   *  registry already knows. Pi is refused with an explanatory 400 because
   *  native pi sessions are auto-discovered into the registry by the
   *  SessionWatcher and therefore already covered by GET /sessions. */
  async function handleListNativeSessions(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    try {
      const query = new URL(req.url ?? '/api/v1/sessions/native', 'http://localhost').searchParams;
      let runtimes: NativeRuntime[];
      const runtimeParam = query.get('runtime');
      if (runtimeParam === null || runtimeParam.trim() === '') {
        runtimes = [...NATIVE_RUNTIMES];
      } else {
        const parts = runtimeParam.split(',').map((s) => s.trim()).filter(Boolean);
        for (const part of parts) {
          if (part === 'pi') {
            sendJson(res, 400, {
              error: 'Native pi sessions are auto-discovered into the session registry by the SessionWatcher and are already returned by GET /sessions; the native scan covers claude, commandcode, opencode, antigravity',
              code: ErrorCode.INVALID_REQUEST,
            });
            return;
          }
          if (!(NATIVE_RUNTIMES as readonly string[]).includes(part)) {
            sendJson(res, 400, { error: `Unsupported native runtime: ${part}. Valid runtimes: ${NATIVE_RUNTIMES.join(', ')}`, code: ErrorCode.INVALID_REQUEST });
            return;
          }
        }
        runtimes = parts as NativeRuntime[];
      }
      let limit = 20;
      const limitParam = query.get('limit');
      if (limitParam !== null) {
        if (!/^\d+$/.test(limitParam) || Number(limitParam) < 1 || Number(limitParam) > 200) {
          sendJson(res, 400, { error: 'limit must be an integer between 1 and 200', code: ErrorCode.INVALID_REQUEST });
          return;
        }
        limit = Number(limitParam);
      }
      let since: Date | undefined;
      const sinceParam = query.get('since');
      if (sinceParam !== null) {
        const parsed = parseSinceParam(sinceParam);
        if (parsed === null) {
          sendJson(res, 400, { error: 'since must be an ISO 8601 timestamp or epoch milliseconds', code: ErrorCode.INVALID_REQUEST });
          return;
        }
        since = new Date(parsed);
      }
      let before: Date | undefined;
      const beforeParam = query.get('before');
      if (beforeParam !== null) {
        const parsed = parseSinceParam(beforeParam);
        if (parsed === null) {
          sendJson(res, 400, { error: 'before must be an ISO 8601 timestamp or epoch milliseconds', code: ErrorCode.INVALID_REQUEST });
          return;
        }
        before = new Date(parsed);
      }

      const known = {
        claudeSessionIds: new Map<string, { id: string; sessionClass?: 'validation' }>(),
        commandCodeNativeSessionIds: new Map<string, { id: string; sessionClass?: 'validation' }>(),
        opencodeSessionIds: new Map<string, { id: string; sessionClass?: 'validation' }>(),
        antigravityConversationIds: new Map<string, { id: string; sessionClass?: 'validation' }>(),
        devinSessionIds: new Map<string, { id: string; sessionClass?: 'validation' }>(),
      };
      for (const entry of await sessionRegistry.listAll()) {
        // Contract 1.65.0: carry the recorded class (if any) alongside the id
        // so the scan can echo it additively on known sessions.
        const withClass = (id: string): { id: string; sessionClass?: 'validation' } =>
          entry.sessionClass === 'validation' ? { id, sessionClass: 'validation' } : { id };
        if (entry.claudeSessionId) known.claudeSessionIds.set(entry.claudeSessionId, withClass(entry.id));
        if (entry.commandCodeNativeSessionId) known.commandCodeNativeSessionIds.set(entry.commandCodeNativeSessionId, withClass(entry.id));
        if (entry.opencodeSessionId) known.opencodeSessionIds.set(entry.opencodeSessionId, withClass(entry.id));
        if (entry.antigravityConversationId) known.antigravityConversationIds.set(entry.antigravityConversationId, withClass(entry.id));
        if (entry.devinNativeSessionId) known.devinSessionIds.set(entry.devinNativeSessionId, withClass(entry.id));
      }

      const result = await scanNativeSessions({ runtimes, limit, since, before, roots: nativeRoots, known });
      sendJson(res, 200, {
        sessions: result.items,
        truncated: result.truncated,
        scannedRoots: result.scannedRoots,
      } satisfies NativeSessionsResponse);
    } catch (err) {
      logger.errorObject('Failed to scan native sessions', err);
      sendJson(res, 500, { error: 'Failed to scan native sessions', code: ErrorCode.INTERNAL_ERROR });
    }
  }

  async function buildSessionDetail(sessionId: string): Promise<SessionDetail | null> {
    const commandCodeEntry = await commandCodeService?.getSession(sessionId);
    if (commandCodeEntry) return commandCodeSessionDetail(commandCodeEntry);
    const entry = await getNonCommandCodeRegistryEntry(sessionId);
    if (!entry) return null;

    const detail: SessionDetail = {
      sessionId: entry.id,
      sessionPath: entry.path,
      runtime: entry.sdkType as SessionRuntime,
      executionInstanceId: resolveExecutionInstanceId(entry),
      cwd: entry.cwd,
      model: entry.model,
      modelSelector: modelSelectorForEntry(entry),
      status: entry.status === 'error' ? 'error' : 'idle',
      messageCount: entry.messageCount,
      firstMessage: entry.firstMessage,
      createdAt: entry.createdAt,
      lastActivity: entry.lastActivity,
    };

    if (entry.sdkType === 'claude') {
      const [stats, context, backendMode] = await Promise.all([
        claudeService.getSessionStats(sessionId),
        claudeService.getContextUsage(sessionId),
        claudeService.getBackendMode(),
      ]);

      detail.backendMode = backendMode;
      detail.pinned = claudeService.isSessionPinned(sessionId);
      const claudePinUntil = apiPinDeadline(sessionId);
      if (claudePinUntil) detail.pinnedUntil = claudePinUntil;
      detail.status = claudeService.isRunning(sessionId) ? 'running' : detail.status;
      // Expose Claude-specific profile metadata (never secrets)
      if (entry.claudeProfileId) {
        (detail as SessionDetail & { claudeProfileId?: string; claudeProfileBackend?: string; claudeProviderId?: string }).claudeProfileId = entry.claudeProfileId;
        (detail as SessionDetail & { claudeProfileBackend?: string }).claudeProfileBackend = entry.claudeProfileBackend;
        (detail as SessionDetail & { claudeProviderId?: string }).claudeProviderId = entry.claudeProviderId;
      }
      if (stats) {
        // Contract 1.64.0 (correction): nativeSessionId reports the NATIVE
        // Claude session id (the transcript filename id) once the runtime has
        // confirmed it — previously this held the Pi Web UI registry session
        // id, which duplicated `sessionId` and was never the id the Claude
        // process runs under (census bug 2).
        if (entry.nativeSessionId) detail.nativeSessionId = entry.nativeSessionId;
        detail.sessionFile = stats.sessionFile;
        detail.model = stats.model ?? detail.model;
        detail.tokens = { input: stats.tokens.input, output: stats.tokens.output, total: stats.tokens.total };
        detail.cost = stats.cost;
        detail.stats = {
          userMessages: stats.userMessages,
          assistantMessages: stats.assistantMessages,
          toolCalls: stats.toolCalls,
          toolResults: stats.toolResults,
          totalMessages: stats.totalMessages,
        };
        detail.lastActivityAt = stats.lastActivityAt ?? undefined;
      }
      detail.context = {
        contextWindow: context?.contextWindow,
        used: context?.tokens,
        percent: context?.percent,
      };
      return finalizeSessionDetail(detail, entry);
    }

    if (entry.sdkType === 'opencode') {
      const stats = await opencodeService.getSessionStats(sessionId);
      const context = opencodeService.getContextUsage(sessionId);
      detail.backendMode = 'server';
      detail.pinned = opencodeService.isSessionPinned(sessionId);
      const opencodePinUntil = apiPinDeadline(sessionId);
      if (opencodePinUntil) detail.pinnedUntil = opencodePinUntil;
      detail.status = opencodeService.isRunning(sessionId) ? 'running' : detail.status;
      if (stats) {
        detail.nativeSessionId = entry.nativeSessionId ?? entry.opencodeSessionId ?? stats.sessionId;
        detail.model = stats.model ?? detail.model;
        detail.tokens = { input: stats.tokens.input, output: stats.tokens.output, total: stats.tokens.total };
        detail.cost = stats.cost;
        detail.stats = {
          userMessages: stats.userMessages,
          assistantMessages: stats.assistantMessages,
          toolCalls: stats.toolCalls,
          toolResults: stats.toolResults,
          totalMessages: stats.totalMessages,
        };
      }
      detail.context = {
        contextWindow: context?.contextWindow,
        used: context?.tokens,
        percent: context?.percent,
      };
      return finalizeSessionDetail(detail, entry);
    }

    if (entry.sdkType === 'devin') {
      const stats = await devinService?.getSessionStats(sessionId);
      detail.backendMode = 'acp';
      detail.pinned = devinService?.isSessionPinned(sessionId) ?? false;
      const devinPinUntil = apiPinDeadline(sessionId);
      if (devinPinUntil) detail.pinnedUntil = devinPinUntil;
      detail.status = (devinService?.isRunning(sessionId) ?? false) ? 'running' : detail.status;
      // Contract 1.64.0: the native `devin acp` session id (e.g. brass-akubra).
      if (entry.devinNativeSessionId) detail.nativeSessionId = entry.devinNativeSessionId;
      if (stats) {
        detail.sessionFile = stats.sessionFile;
        detail.model = stats.model ?? detail.model;
        detail.tokens = {
          input: stats.tokens.input,
          output: stats.tokens.output,
          total: stats.tokens.total,
        };
        detail.stats = {
          userMessages: stats.userMessages,
          assistantMessages: stats.assistantMessages,
          toolCalls: stats.toolCalls,
          toolResults: stats.toolResults,
          totalMessages: stats.totalMessages,
        };
        detail.pinned = stats.pinned || detail.pinned;
      }
      return finalizeSessionDetail(detail, entry);
    }

    if (entry.sdkType === 'antigravity') {
      const stats = await antigravityService.getSessionStats(sessionId);
      detail.backendMode = 'subprocess';
      detail.pinned = antigravityService.isSessionPinned(sessionId);
      const antigravityPinUntil = apiPinDeadline(sessionId);
      if (antigravityPinUntil) detail.pinnedUntil = antigravityPinUntil;
      detail.status = antigravityService.isRunning(sessionId) ? 'running' : detail.status;
      // Contract 1.64.0: the agy conversation id is the native id — known from
      // the init event (or the first finalised turn), matching the list item.
      if (entry.antigravityConversationId) detail.nativeSessionId = entry.antigravityConversationId;
      if (stats) {
        detail.model = stats.model ?? detail.model;
        detail.stats = {
          userMessages: stats.userMessages,
          assistantMessages: stats.assistantMessages,
          toolCalls: 0,
          toolResults: 0,
          totalMessages: stats.totalMessages,
        };
      }
      return finalizeSessionDetail(detail, entry);
    }

    const agentSession = multiSessionManager.getAgentSession(entry.path);
    detail.backendMode = 'native';
    detail.pinned = multiSessionManager.isSessionPinned(entry.path);
    const piPinUntil = apiPinDeadline(sessionId);
    if (piPinUntil) detail.pinnedUntil = piPinUntil;
    if (agentSession) {
      const stats = agentSession.getSessionStats();
      const context = agentSession.getContextUsage();
      detail.nativeSessionId = agentSession.sessionId;
      detail.sessionFile = agentSession.sessionFile;
      detail.model = agentSession.model ? `${agentSession.model.provider}/${agentSession.model.id}` : detail.model;
      detail.tokens = {
        input: stats.tokens?.input ?? 0,
        output: stats.tokens?.output ?? 0,
        total: stats.tokens?.total ?? ((stats.tokens?.input ?? 0) + (stats.tokens?.output ?? 0)),
      };
      detail.cost = stats.cost ?? 0;
      detail.stats = {
        userMessages: stats.userMessages ?? 0,
        assistantMessages: stats.assistantMessages ?? 0,
        toolCalls: stats.toolCalls ?? 0,
        toolResults: stats.toolResults ?? 0,
        totalMessages: stats.totalMessages ?? 0,
      };
      detail.context = {
        contextWindow: context?.contextWindow,
        used: context?.tokens ?? undefined,
        percent: context?.percent ?? undefined,
      };
    }
    return finalizeSessionDetail(detail, entry);
  }

  async function handleGetSession(
    _req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
  ): Promise<void> {
    try {
      const detail = await buildSessionDetail(sessionId);
      if (!detail) {
        sendJson(res, 404, enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, 'Session not found'));
        return;
      }
      // Contract 1.27.0: goal summary so polling parents see goal state in the
      // same call as liveness. Never fatal.
      try {
        const commandCodeEntry = await commandCodeService?.findSession(sessionId);
        const goal = commandCodeEntry
          ? await readCommandCodeGoalProjection(commandCodeEntry)
          : await (async () => {
              const entry = await getNonCommandCodeRegistryEntry(sessionId);
              return entry ? await readGoalProjection(entry) : null;
            })();
        if (goal) (detail as unknown as Record<string, unknown>).goal = goal;
      } catch { /* non-fatal */ }
      // Contract 1.45.0 (S8): ownership snapshot for Pi sessions — display
      // only; reading it never recovers, refuses, or modifies leases.
      try {
        const ownershipEntry = await getNonCommandCodeRegistryEntry(sessionId);
        if (ownershipEntry?.sdkType === 'pi' && ownershipEntry.path) {
          const snapshot = readPiOwnershipStatus(ownershipEntry.path);
          const leaseRecord = readPiLeaseRecord(ownershipEntry.path);
          (detail as unknown as Record<string, unknown>).ownership = {
            status: snapshot.status,
            ...(snapshot.reason ? { reason: snapshot.reason } : {}),
            ...(snapshot.ownerPid !== undefined ? { ownerPid: snapshot.ownerPid } : {}),
            ...(snapshot.ownerMode !== undefined ? { ownerMode: snapshot.ownerMode } : {}),
            ...(snapshot.updatedAt !== undefined ? { updatedAt: new Date(snapshot.updatedAt).toISOString() } : {}),
            ...(leaseRecord?.state ? { leaseState: leaseRecord.state } : {}),
          };
        }
      } catch { /* non-fatal */ }
      // Contract 1.34.0 child surfacing: additive children list + parent id so
      // parents can re-hydrate cards after reload and clients can badge children.
      try {
        const entry = await sessionRegistry.get(sessionId);
        if (entry?.parentSessionId) {
          (detail as unknown as Record<string, unknown>).parentSessionId = entry.parentSessionId;
          if (entry.parentSource) {
            (detail as unknown as Record<string, unknown>).parentSource = entry.parentSource;
          }
        }
        const all = await sessionRegistry.listAll();
        const children = all.filter((e) => e.parentSessionId === sessionId);
        if (children.length > 0) {
          (detail as unknown as Record<string, unknown>).children = children.map((c) => ({
            sessionId: c.id,
            runtime: c.sdkType,
            model: c.model,
            status: c.status,
            parentSessionId: c.parentSessionId,
            lastActivity: c.lastActivity,
          }));
        }
      } catch { /* non-fatal */ }
      sendJson(res, 200, detail);
    } catch (err) {
      logger.errorObject('Failed to get session', err);
      sendJson(res, 500, { error: 'Failed to get session', code: ErrorCode.INTERNAL_ERROR });
    }
  }

  async function handleGetSessionInfo(
    _req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
  ): Promise<void> {
    try {
      // Command Code sessions resolve through buildSessionDetail like every
      // other runtime; the pre-WP1 browser-contained 404 hide was removed with
      // the shadow/browser partition and must not come back.
      const detail = await buildSessionDetail(sessionId);
      if (!detail) {
        sendJson(res, 404, enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, 'Session not found'));
        return;
      }
      // Contract 1.27.0: goal summary so polling parents see goal state in the
      // same call as liveness. Never fatal.
      try {
        const commandCodeEntry = await commandCodeService?.findSession(sessionId);
        const goal = commandCodeEntry
          ? await readCommandCodeGoalProjection(commandCodeEntry)
          : await (async () => {
              const entry = await getNonCommandCodeRegistryEntry(sessionId);
              return entry ? await readGoalProjection(entry) : null;
            })();
        if (goal) (detail as unknown as Record<string, unknown>).goal = goal;
      } catch { /* non-fatal */ }
      // Contract 1.34.0 child surfacing: additive children list + parent id so
      // parents can re-hydrate cards after reload and clients can badge children.
      try {
        const entry = await sessionRegistry.get(sessionId);
        if (entry?.parentSessionId) {
          (detail as unknown as Record<string, unknown>).parentSessionId = entry.parentSessionId;
          if (entry.parentSource) {
            (detail as unknown as Record<string, unknown>).parentSource = entry.parentSource;
          }
        }
        const all = await sessionRegistry.listAll();
        const children = all.filter((e) => e.parentSessionId === sessionId);
        if (children.length > 0) {
          (detail as unknown as Record<string, unknown>).children = children.map((c) => ({
            sessionId: c.id,
            runtime: c.sdkType,
            model: c.model,
            status: c.status,
            parentSessionId: c.parentSessionId,
            lastActivity: c.lastActivity,
          }));
        }
      } catch { /* non-fatal */ }
      sendJson(res, 200, detail);
    } catch (err) {
      logger.errorObject('Failed to get session info', err);
      sendJson(res, 500, { error: 'Failed to get session info', code: ErrorCode.INTERNAL_ERROR });
    }
  }

  async function commandCodeTranscript(record: CommandCodeInternalSessionRecord, scope: 'visible_recent' | 'visible_full'): Promise<TranscriptResponse> {
    const events = await commandCodeService!.getReplayEvents(record.sessionId);
    const projected = replayEventsToVisibleItems(commandCodeEventsToScreenEvents(events));
    // Journals written before user message events were introduced still have a
    // useful last prompt in the session record. Keep that bounded compatibility
    // fallback, but never duplicate it when the normalized journal has users.
    const allItems: TranscriptResponse['items'] = projected.length > 0 && projected.some((item) => item.kind === 'user')
      ? projected
      : record.lastMessage
        ? [{ kind: 'user', text: record.lastMessage }, ...projected]
        : projected;
    const bounded = scope === 'visible_recent' && allItems.length > 20 ? allItems.slice(-20) : allItems;
    return {
      sessionId: record.sessionId,
      runtime: 'commandcode',
      scope,
      itemCount: bounded.length,
      truncated: bounded.length !== allItems.length,
      items: bounded,
      source: {
        sessionId: record.sessionId,
        displayName: record.firstMessage?.slice(0, 50) || record.sessionId,
        sdkType: 'commandcode',
        cwd: record.cwd,
        createdAt: record.createdAt,
        lastActivity: record.updatedAt,
      },
    };
  }

  async function handleCommandCodeEvidence(
    res: ServerResponse,
    record: CommandCodeInternalSessionRecord,
    query: URLSearchParams,
  ): Promise<void> {
    await runReceipts.init();
    const expansions = parseEvidenceExpansions(query.get('expand'));
    const limit = parseEvidenceLimit(query.get('limit'));
    const receipts = runReceipts.listBySession(record.sessionId)
      .sort((a, b) => Date.parse(b.terminalAt ?? b.acceptedAt) - Date.parse(a.terminalAt ?? a.acceptedAt));
    const diagnostics = record.diagnostics ? [{
      ts: record.updatedAt,
      level: record.diagnostics.protocolError ? 'warn' : 'info',
      component: 'CommandCodeService',
      msg: record.diagnostics.protocolError ?? `Command Code state=${record.state}`,
      runtime: 'commandcode',
      executionInstanceId: record.executionInstanceId,
    }] : [];
    const response: SessionEvidenceResponse = {
      sessionId: record.sessionId,
      runtime: 'commandcode',
      aliases: {
        internalId: record.sessionId,
        path: record.sessionId,
        ...(record.nativeSessionId ? { commandCodeNativeSessionId: record.nativeSessionId } : {}),
      },
      status: record.state === 'running' ? 'running' : record.state === 'failed' || record.state === 'aborted' ? 'error' : 'idle',
      backendMode: 'subprocess',
      model: record.modelSelector,
      cwd: record.cwd,
      messageCount: record.messageCount,
      createdAt: record.createdAt,
      lastActivity: record.updatedAt,
      executionInstanceId: record.executionInstanceId,
      effort: record.effort,
      defaultEffort: record.defaultEffort,
      ...(receipts[0]?.tokenUsage ? { tokenUsage: receipts[0].tokenUsage } : {}),
      activity: { status: record.state === 'running' ? 'running' : record.state === 'failed' || record.state === 'aborted' ? 'error' : 'idle', lastActivity: record.updatedAt },
      sources: {
        registryPath: 'private command-code session store',
        runtime: {
          executionInstanceId: record.executionInstanceId,
          eventJournal: record.eventJournalRef,
          nativeTranscript: 'owned by Command Code; not read or copied by Pi Web UI',
        },
        commands: [],
        journal: {
          ...(await commandCodeService!.getJournalStats(record.sessionId)) ?? { exists: false, eventCount: 0, byteSize: 0, maxBytes: 0 },
          lastProjection: (() => {
            const projection = commandCodeService!.getLastReplayProjection();
            return projection && projection.sessionId === record.sessionId
              ? { at: projection.at, inputCount: projection.inputCount, outputCount: projection.outputCount, collapsed: projection.collapsed }
              : undefined;
          })(),
        },
      },
      diagnostics: { processLocal: true, expanded: expansions.has('diagnostics'), records: expansions.has('diagnostics') ? diagnostics : diagnostics.slice(-3) },
      receiptSummary: { durable: true, count: receipts.length, ...(receipts[0] ? { latest: receipts[0] } : {}) },
      retention: evidenceRetention(record.sessionId),
      residency: { state: record.state === 'running' ? 'materialized' : 'not_materialized', observedAt: new Date().toISOString() },
      runChronology: receipts.slice(0, 3).map((receipt) => ({
        runId: receipt.runId, status: receipt.status, acceptedAt: receipt.acceptedAt,
        ...(receipt.startedAt ? { startedAt: receipt.startedAt } : {}),
        ...(receipt.agentEndAt ? { agentEndAt: receipt.agentEndAt } : {}),
        ...(receipt.terminalAt ? { terminalAt: receipt.terminalAt } : {}),
        ...(receipt.errorCode ? { errorCode: receipt.errorCode } : {}),
        ...(receipt.liveness ? { liveness: receipt.liveness } : {}),
        ...(receipt.tokenUsage ? { tokenUsage: receipt.tokenUsage } : {}),
        ...(receipt.outputEvidence ? { outputEvidence: { disposition: receipt.outputEvidence.disposition } } : {}),
      })),
      warnings: [
        'Command Code credentials and native transcripts remain private and are not copied here.',
        'The private normalized journal is the Pi Web UI replay source.',
      ],
      links: evidenceLinks(record.sessionId),
    };
    if (expansions.has('runs')) response.runReceipts = receipts.slice(0, limit);
    if (expansions.has('transcript')) response.transcript = await commandCodeTranscript(record, 'visible_recent');
    if (expansions.has('screen')) {
      const events = await commandCodeService!.getReplayEvents(record.sessionId);
      const screenView = projectDefaultViewFromEvents(commandCodeEventsToScreenEvents(events), { expand: parseScreenViewExpand(query.get('expand')) });
      response.screen = {
        sessionId: record.sessionId, runtime: 'commandcode', view: 'screen', expanded: screenView.expanded,
        screenView, markdown: renderScreenViewMarkdown(screenView),
        source: { sessionId: record.sessionId, displayName: record.firstMessage?.slice(0, 50) || record.sessionId, sdkType: 'commandcode', cwd: record.cwd, createdAt: record.createdAt, lastActivity: record.updatedAt },
      };
    }
    sendJson(res, 200, response);
  }

  async function handleGetSessionEvidence(
    _req: IncomingMessage,
    res: ServerResponse,
    identifier: string,
    query: URLSearchParams,
  ): Promise<void> {
    try {
      const commandCodeEntry = await commandCodeService?.findSession(identifier);
      if (commandCodeEntry) {
        await handleCommandCodeEvidence(res, commandCodeEntry, query);
        return;
      }
      const entry = await resolveSessionEntry(identifier);
      if (!entry) {
        sendJson(res, 404, enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, 'Session not found'));
        return;
      }

      const expansions = parseEvidenceExpansions(query.get('expand'));
      const limit = parseEvidenceLimit(query.get('limit'));
      const status = evidenceStatus(entry);
      let model = entry.model;
      try {
        model = currentRunModel(entry);
      } catch {
        // Registry metadata remains a sufficient fallback for evidence lookup.
      }
      const backendMode = await evidenceBackendMode(entry);
      // Ensure restart-surviving receipts are loaded before building the durable
      // summary; the default bundle must not silently look empty during startup.
      await runReceipts.init();
      const diagnosticLimit = expansions.has('diagnostics') ? limit : Math.min(limit, EVIDENCE_DEFAULT_LIMIT);
      const diagnosticRecords = [
        ...getRecentLogs({ sessionId: entry.id, limit: diagnosticLimit }),
        ...(entry.path !== entry.id
          ? getRecentLogs({ sessionId: entry.path, limit: diagnosticLimit })
          : []),
      ]
        .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
        .slice(-diagnosticLimit)
        .map((record) => compactDiagnosticRecord(
          record,
          entry.firstMessage,
          expansions.has('diagnostics') ? 320 : 180,
        ));
      const receipts = runReceipts
        .listBySession(entry.id)
        .sort((a, b) => Date.parse(b.terminalAt ?? b.acceptedAt) - Date.parse(a.terminalAt ?? a.acceptedAt));
      const sources = evidenceSources(entry);
      const response: SessionEvidenceResponse = {
        sessionId: entry.id,
        runtime: entry.sdkType as SessionRuntime,
        aliases: {
          internalId: entry.id,
          path: entry.path,
          ...(entry.claudeSessionId ? { claudeSessionId: entry.claudeSessionId } : {}),
          ...(entry.opencodeSessionId ? { opencodeSessionId: entry.opencodeSessionId } : {}),
          ...(entry.antigravityConversationId ? { antigravityConversationId: entry.antigravityConversationId } : {}),
        },
        status,
        ...(backendMode ? { backendMode } : {}),
        ...(model ? { model } : {}),
        cwd: entry.cwd,
        messageCount: entry.messageCount,
        createdAt: entry.createdAt,
        lastActivity: entry.lastActivity,
        executionInstanceId: resolveExecutionInstanceId(entry),
        activity: { status, lastActivity: entry.lastActivity },
        sources,
        diagnostics: {
          processLocal: true,
          expanded: expansions.has('diagnostics'),
          records: diagnosticRecords,
        },
        receiptSummary: {
          durable: true,
          count: receipts.length,
          // Bounded bundle: keep the raw status + nested liveness evidence, but
          // omit the §5 top-level mirrors, which are redundant derivations.
          ...(receipts[0] ? { latest: compactReceiptForEvidenceBundle(receipts[0]) } : {}),
        },
        retention: evidenceRetention(entry.id),
        residency: evidenceResidency(entry),
        runChronology: receipts.slice(0, 3).map((receipt) => ({
          runId: receipt.runId,
          status: receipt.status,
          acceptedAt: receipt.acceptedAt,
          ...(receipt.startedAt ? { startedAt: receipt.startedAt } : {}),
          ...(receipt.agentEndAt ? { agentEndAt: receipt.agentEndAt } : {}),
          ...(receipt.terminalAt ? { terminalAt: receipt.terminalAt } : {}),
          ...(receipt.errorCode ? { errorCode: receipt.errorCode } : {}),
          ...(receipt.liveness ? { liveness: receipt.liveness } : {}),
          ...(receipt.outputEvidence ? { outputEvidence: { disposition: receipt.outputEvidence.disposition } } : {}),
        })),
        control: {
          askUserQuestions: extractQuestionControlEvents(broker.getRecentEvents(entry.id, EVIDENCE_MAX_LIMIT)),
        },
        warnings: [
          'Diagnostics reset on restart.',
          'Receipts/source files are durable; bundle is bounded.',
          'Residency is materialisation only, not progress, quiescence, or semantic completion.',
        ],
        links: evidenceLinks(entry.id),
      };

      if (expansions.has('runs')) {
        response.runReceipts = receipts.slice(0, limit);
      }
      if (expansions.has('transcript')) {
        const loaded = await loadSessionTranscript(entry, 'visible_recent');
        response.transcript = {
          sessionId: entry.id,
          runtime: entry.sdkType as SessionRuntime,
          ...loaded.transcript,
        };
      }
      if (expansions.has('screen')) {
        const events = await loadScreenViewEvents(entry);
        const screenView = projectDefaultViewFromEvents(events, {
          expand: parseScreenViewExpand(query.get('expand')),
        });
        response.screen = {
          sessionId: entry.id,
          runtime: entry.sdkType as SessionRuntime,
          view: 'screen',
          expanded: screenView.expanded,
          screenView,
          markdown: renderScreenViewMarkdown(screenView),
          source: {
            sessionId: entry.id,
            displayName: entry.firstMessage?.slice(0, 50) ?? entry.id,
            sdkType: entry.sdkType as SessionRuntime,
            cwd: entry.cwd,
            createdAt: entry.createdAt,
            lastActivity: entry.lastActivity,
          },
        };
      }

      if (expansions.size === 0) {
        while (
          response.diagnostics.records.length > 0
          && Buffer.byteLength(JSON.stringify(response)) > EVIDENCE_DEFAULT_MAX_BYTES
        ) {
          response.diagnostics.records.shift();
        }
      }

      sendJson(res, 200, response);
    } catch (err) {
      logger.errorObject('Failed to build session evidence', err);
      sendJson(res, 500, { error: 'Failed to build session evidence', code: ErrorCode.INTERNAL_ERROR });
    }
  }

  async function handleGetRunReceipt(
    _req: IncomingMessage,
    res: ServerResponse,
    runId: string,
  ): Promise<void> {
    await runReceipts.init();
    const receipt = runReceipts.get(runId);
    if (!receipt || (receipt.runtime === 'commandcode' && !(await commandCodeService?.getSession(receipt.sessionId)))) {
      sendJson(res, 404, enrichedErrorBody(ErrorCode.RUN_NOT_FOUND, 'Run receipt not found'));
      return;
    }
    sendJson(res, 200, receipt);
  }

  async function handleGetSessionHistory(
    _req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
  ): Promise<void> {
    try {
      const commandCodeEntry = await commandCodeService?.findSession(sessionId);
      if (commandCodeEntry) {
        sendJson(res, 200, { sessionId: commandCodeEntry.sessionId, runtime: 'commandcode', events: (await commandCodeService!.getReplayEvents(commandCodeEntry.sessionId)).map((event) => ({ ...event })) } satisfies SessionHistoryResponse);
        return;
      }
      const entry = await getNonCommandCodeRegistryEntry(sessionId);
      if (!entry) {
        sendJson(res, 404, enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, 'Session not found'));
        return;
      }

      let events: Array<Record<string, unknown>> = [];
      if (entry.sdkType === 'claude') {
        events = await claudeService.getReplayEvents(sessionId);
      } else if (entry.sdkType === 'opencode') {
        events = await opencodeService.getReplayEvents(sessionId);
      } else if (entry.sdkType === 'antigravity') {
        events = await antigravityService.getReplayEvents(sessionId);
      } else if (entry.sdkType === 'devin') {
        events = (await devinService?.getReplayEvents(sessionId)) ?? [];
      } else if (entry.sdkType === 'pi') {
        // Pi has no native NormalizedEvent history; build one from the
        // session JSONL via the source adapter.
        const source = {
          sessionId: entry.id,
          displayName: entry.firstMessage?.slice(0, 50) ?? entry.id,
          sdkType: 'pi' as const,
          cwd: entry.cwd,
          createdAt: entry.createdAt,
          lastActivity: entry.lastActivity,
        };
        const adapted = await extractPiTranscript(entry.path, source, 'visible_full');
        events = adapted.transcript.items.map((item) => ({
          type: item.kind === 'tool' ? 'tool_execution_end' : 'message_end',
          sessionId,
          timestamp: item.timestamp ?? Date.now(),
          data: {
            role: item.kind,
            text: item.text,
            toolName: item.toolName,
            toolPrimaryArg: item.toolPrimaryArg,
          },
        }));
      } else {
        sendJson(res, 501, { error: `Replay history not supported for runtime: ${entry.sdkType}`, code: ErrorCode.NOT_IMPLEMENTED });
        return;
      }

      sendJson(res, 200, {
        sessionId,
        runtime: entry.sdkType,
        events,
      } satisfies SessionHistoryResponse);
    } catch (err) {
      logger.errorObject('Failed to get session history', err);
      sendJson(res, 500, { error: 'Failed to get session history', code: ErrorCode.INTERNAL_ERROR });
    }
  }

  async function deleteSessionFiles(entry: { sdkType: string; path: string; id: string }): Promise<void> {
    switch (entry.sdkType) {
      case 'pi': {
        try {
          const s = await stat(entry.path);
          if (s.isDirectory()) {
            await archiveSessionPathBeforeDelete(entry.path);
            await rm(entry.path, { recursive: true, force: true });
          } else {
            await archiveSessionPathBeforeDelete(entry.path);
            await unlink(entry.path);
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
        break;
      }
      case 'claude': {
        const jsonlFile = path.join(claudeSessionDir, `${entry.id}.jsonl`);
        try {
          await archiveSessionPathBeforeDelete(jsonlFile);
          await unlink(jsonlFile);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
        break;
      }
      case 'antigravity': {
        const jsonlFile = path.join(antigravitySessionDir, `${entry.id}.jsonl`);
        try {
          await archiveSessionPathBeforeDelete(jsonlFile);
          await unlink(jsonlFile);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
        const logsDir = path.join(antigravitySessionDir, 'agy-logs');
        try {
          const logFiles = await readdir(logsDir);
          for (const logFile of logFiles) {
            if (logFile.startsWith(`${entry.id}-`)) {
              const logPath = path.join(logsDir, logFile);
              await archiveSessionPathBeforeDelete(logPath);
              await unlink(logPath);
            }
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
        break;
      }
      case 'opencode':
        break;
      case 'commandcode':
        // Command Code owns its private journal/native home; deletion is handled
        // by CommandCodeService.deleteSession before this helper is reached.
        break;
    }
  }

  function forgetGoalTracking(key: string): void {
    try {
      getGoalIdStore().delete(key);
      goalStall.monitor?.forget(key);
    } catch { /* cleanup is best-effort */ }
  }

  async function handleDeleteSession(
    _req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
  ): Promise<void> {
    try {
      const commandCodeEntry = await commandCodeService?.findSession(sessionId);
      if (commandCodeEntry) {
        await runReceipts.cancelSession(commandCodeEntry.sessionId);
        disposal.dispose(commandCodeEntry.sessionId);
        forgetGoalTracking(commandCodeEntry.sessionId);
        broker.clear(commandCodeEntry.sessionId);
        // Release every source-owned claim while the Command Code record is
        // still resolvable. Deleting first would make unpinSessionById unable
        // to find the runtime record and leave durable retention leases behind.
        await watchManager.delete(commandCodeEntry.sessionId);
        if (pinExpiry) await pinExpiry.clear(commandCodeEntry.sessionId);
        await unpinSessionById(commandCodeEntry.sessionId).catch(() => false);
        await commandCodeService!.deleteSession(commandCodeEntry.sessionId);
        // Correction 01 (Luna r1 finding 2): Command Code's delete awaits the
        // session teardown — positive termination acknowledgement.
        deletedSessionCessation?.record(commandCodeEntry.sessionId, 'commandcode', true);
        sendJson(res, 200, { success: true, nativeTranscriptRetained: true });
        return;
      }
      const entry = await getNonCommandCodeRegistryEntry(sessionId);
      if (!entry) {
        sendJson(res, 404, enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, 'Session not found'));
        return;
      }

      // Mark the accepted run cancelled before asking the runtime to abort.
      // Late runtime callbacks cannot overwrite an explicit user deletion.
      await runReceipts.cancelSession(sessionId);

      // Tombstone the session and run every registered per-session dispose
      // handle (queued-run correlations, timers, snapshots, drain handles) so
      // late runtime callbacks cannot repopulate broker/state after deletion.
      disposal.dispose(sessionId);
      // Tombstone the broker-key alias too (Pi publishes under entry.path, not
      // the canonical sessionId), so the broker's deletion fence covers Pi.
      // Idempotent; runs no handles unless a surface registered under the path.
      if (entry.path && entry.path !== sessionId) disposal.dispose(entry.path);
      // Correction 01: a deleted session drops its goal id and stall tracking
      // (id and, for Pi, the path broker key) so a reused key inherits nothing.
      forgetGoalTracking(sessionId);
      if (entry.path && entry.path !== sessionId) forgetGoalTracking(entry.path);

      // Correction 02 (Luna r2, finding 2 remainder): record the deletion
      // BEFORE the runtime abort — the abort of an abort-only runtime
      // (OpenCode) clears isRunning() while the remote cessation is still
      // unacknowledged, and the quiescence callback consults this tracker
      // before any isRunning() truth, so the record must exist from the
      // earliest moment of the deletion window. Pi's awaited dispose and
      // Command Code's awaited delete are termination acknowledgements
      // (released immediately); Claude, OpenCode and Antigravity hold through
      // the bounded deletion grace.
      deletedSessionCessation?.record(
        sessionId,
        entry.sdkType as SessionRuntime,
        entry.sdkType === 'pi',
      );

      if (entry.sdkType === 'claude') {
        claudeService.abort(sessionId);
      } else if (entry.sdkType === 'opencode') {
        opencodeService.abort(sessionId);
      } else if (entry.sdkType === 'antigravity') {
        antigravityService.abort(sessionId);
      } else if (entry.sdkType === 'devin') {
        devinService?.abort(sessionId);
      } else if (entry.sdkType === 'commandcode') {
        await commandCodeService?.abort(sessionId);
      } else {
        const agentSession = multiSessionManager.getAgentSession(entry.path);
        if (agentSession) {
          await agentSession.abort().catch(() => { /* non-fatal */ });
        }
      }

      // Drop the persistent broker-feeding observer for this session and prune
      // its broker replay tail, so a deleted session leaves no live observer,
      // idempotency key, or event buffer behind (lifecycle ownership).
      broker.clear(sessionId);
      if (entry.path && entry.path !== sessionId) broker.clear(entry.path);
      if (entry.sdkType === 'pi') {
        const attached = piObserverByPath.get(entry.path);
        if (attached) {
          multiSessionManager.removeApiObserver?.(entry.path, attached);
          piObserverByPath.delete(entry.path);
        }
        piObservedSessions.delete(entry.path);
      } else if (entry.sdkType === 'opencode') {
        const attached = opencodeObserverById.get(sessionId);
        if (attached) {
          opencodeService.removeApiObserver?.(sessionId, attached);
          opencodeObserverById.delete(sessionId);
        }
        opencodeObservedSessions.delete(sessionId);
      }

      // Release every source-owned claim while the registry/runtime object is
      // still resolvable. A durable-ledger failure is fatal here: deleting the
      // session while leaving a lease behind would resurrect stale ownership on
      // restart. Each release is ownership-scoped and cannot clear another.
      await watchManager.delete(sessionId);
      if (pinExpiry) await pinExpiry.clear(sessionId);
      await unpinSessionById(sessionId).catch(() => false); // human Web UI claim

      if (entry.sdkType === 'pi') {
        // Dispose the live SDK object before unlinking its backing JSONL. This
        // also removes synthetic subscriber and event-handler references.
        // B5: awaited so the bounded session_shutdown emission and the final
        // flush complete before the backing file is unlinked.
        await multiSessionManager.disposeLoadedSession(entry.path);
      }

      // Remove the runtime's persisted session files so the session does not
      // reappear in the UI after a registry rebuild.
      await deleteSessionFiles(entry);

      await sessionRegistry.delete(sessionId);
      sendJson(res, 200, { success: true });
    } catch (err) {
      logger.errorObject('Failed to delete session', err);
      sendJson(res, 500, { error: 'Failed to delete session', code: ErrorCode.INTERNAL_ERROR });
    }
  }

  /**
   * Lane A correction §3: remove a TERMINAL receipt's own queue entry if it is
   * still waiting, and nothing else.
   *
   * Only `removed` is actionable. `dispatched` means the dequeue won the race and
   * the message really is executing (the receipt stays whatever it already says);
   * `unknown` means the owning runtime cannot tell us, so the receipt is not
   * upgraded to a non-execution claim it cannot support.
   */
  async function cleanupTerminalQueuedItem(
    runId: string,
    sessionId: string,
    runtime: SessionRuntime,
    receipt: RunReceipt | undefined,
  ): Promise<void> {
    if (runtime !== 'devin' || !devinService) return;
    // Only a receipt that was QUEUED and is now terminal can own a live queue
    // entry; a dispatched one owns the executing turn instead.
    const wasQueued = receipt?.liveness?.delivery?.state === 'queued';
    if (!wasQueued) return;
    try {
      const outcome = devinService.cancelQueuedItem(sessionId, runId);
      if (outcome === 'removed') {
        // Correction 05, non-blocking evidence issue: this receipt is ALREADY
        // terminal, and `markItemRemoved` deliberately returns a terminal receipt
        // unchanged. Calling it here recorded nothing, so the earlier handback's
        // claim that it "records the honest outcome" was simply not true.
        //
        // The removal itself is still real and still worth doing — the item can
        // no longer execute. But the delivery evidence is NOT rewritten: the
        // receipt's own terminal decision stands, and no capacity is released on
        // the strength of a claim it cannot support.
        logger.info(`[InternalAPI] Terminal receipt ${runId} released its still-queued item (never executed); existing terminal delivery evidence left intact`);
      } else if (outcome === 'dispatched') {
        logger.info(`[InternalAPI] Terminal receipt ${runId} lost the dequeue race; its item is executing and was left alone`);
      } else {
        logger.warn(`[InternalAPI] Terminal receipt ${runId}: queue state unknown; delivery left unconfirmed`);
      }
    } catch (error) {
      // Never let cleanup break the terminal write or the caller's response.
      logger.warn(`Terminal queue cleanup failed for run ${runId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function executePromptWithReceipt(
    runId: string,
    sessionId: string,
    runtime: SessionRuntime,
    message: string,
    mode: PromptMode,
    onEvent: (event: NormalizedEvent) => void,
    onComplete: (error?: Error) => void,
    admittedLease?: { release: () => void; turnToken?: number },
    executionOwnership: ExecutionOwnership = 'owner',
  ): Promise<void> {
    const admissionLease = admittedLease
      ?? (executionOwnership === 'joined' ? undefined : await admission.acquire(runtime, 'P2'));
    if (admissionLease && executionOwnership === 'owner') runReceipts.attachLease(runId, admissionLease);
    let completed = false;
    let completionError: Error | undefined;
    let persistence: Promise<unknown> = Promise.resolve();
    const eventPersistence: Promise<void>[] = [];

    const complete = (error?: Error, cessationBasis?: 'documented_handler_return'): void => {
      if (completed) return;
      completed = true;
      completionError = error;
      // Keep persistence in the turn's promise chain. The transport callback
      // is deliberately deferred until this write completes, so even an SSE
      // client cannot observe success before its terminal receipt is durable.
      const busy = error ? isRuntimeAlreadyRunningError(error) : false;
      // Lane A (W1): a Devin follow-up that lost the race with turn completion
      // provably never entered the queue. Record that as KNOWN non-delivery (via
      // `markItemUnconfirmed`-style evidence) rather than a bare runtime error, so
      // the notice can advise a retry it has actually proven safe.
      const followUpRace = error instanceof DevinFollowUpRaceError;
      // Correction 06 §2 (review finding 2, parent answers 06-q1/q2/q3): the real
      // `cancelQueuedItem` calls this callback with `DevinQueuedItemCancelled`
      // SYNCHRONOUSLY, before returning. Writing a generic `failed / RUNTIME_ERROR`
      // here made the removal owner's later write a no-op on an already-terminal
      // receipt, so the frozen evidence ("proven removal ⇒ cancelled_before_dispatch,
      // only that lease released") was never produced end to end.
      //
      // A TARGETED removal has an owner that writes the proven outcome immediately
      // after this callback returns, so this must not write first. An abort/dispose
      // has NO other owner, so it settles here as an honest proven removal.
      //
      // Discriminate on `name` + `source`, not `instanceof` alone: the service
      // module can be loaded twice (route vs service import graph), which yields a
      // second class object and a false negative.
      const queuedCancelled = error instanceof Error && error.name === 'DevinQueuedItemCancelled';
      const cancelSource = queuedCancelled
        ? ((error as { source?: string }).source ?? 'targeted_removal')
        : undefined;
      const removalOwnedElsewhere = queuedCancelled && cancelSource === 'targeted_removal';
      if (queuedCancelled && !removalOwnedElsewhere) {
        logger.info(
          `[InternalAPI] Queued item ${runId} cancelled by ${cancelSource} (no other owner): settling as proven non-execution`,
        );
      }
      const terminalWrite = removalOwnedElsewhere
        ? Promise.resolve(undefined)
        : queuedCancelled
          ? runReceipts.markItemRemoved(runId)
          : busy
        ? runReceipts.rejectBeforeDispatch(runId, { status: 'cancelled', errorCode: ErrorCode.SESSION_BUSY })
        : followUpRace
          ? runReceipts.markFollowUpRaceLost(runId)
          : runReceipts.finish(runId, error
            ? {
                status: 'failed',
                errorCode: isExecutionPolicyError(error)
                  ? error.code
                  : error instanceof PiModelBindingError
                    ? ErrorCode.MODEL_NOT_APPLIED
                    : runtimeErrorCode(error, runtime),
              }
            : cessationBasis
              ? { status: 'completed', cessationBasis }
              : {});
      persistence = terminalWrite.then((receipt) => {
        if (receipt?.phase7Shadow) logPhase7Shadow(runId, receipt.phase7Shadow);
        return receipt;
      });
    };

    let executionError: Error | undefined;
    let executionCancelled = false;
    let cleanupExecution: (() => void) | undefined;
    const cancelExecution = (): void => {
      executionCancelled = true;
      cleanupExecution?.();
    };
    const execution = executePrompt(
      sessionId,
      runtime,
      message,
      mode,
      (event) => {
        eventPersistence.push(runReceipts.observeEvent(runId, event));
        onEvent(event);
      },
      complete,
      admittedLease?.turnToken,
      runId,
      (cleanup) => {
        cleanupExecution = cleanup;
        if (executionCancelled) cleanup();
      },
      () => executionCancelled,
    ).then(() => {
      // Existing runtimes normally call onComplete at their turn boundary. The
      // fallback keeps the receipt explicit if a runtime returns without doing
      // so, without inventing a new runtime-specific completion hook.
      if (!completed) complete();
    }).catch((error) => {
      executionError = error instanceof Error ? error : new Error(String(error));
      complete(executionError);
    });

    const winner = await Promise.race([
      execution.then(() => ({ kind: 'execution' as const })),
      runReceipts.waitForTerminal(runId).then((receipt) => ({ kind: 'terminal' as const, receipt })),
    ]);
    if (winner.kind === 'terminal' && winner.receipt.errorCode === ErrorCode.TURN_STALLED) {
      const stalled = new TurnStalledError();
      complete(stalled);
      // A joined receipt observes another request's runtime turn. Once its own
      // watchdog expires, detach its observers so a later/newer turn cannot
      // satisfy this receipt. Only the actual execution owner may abort the
      // runtime; a monitor/steer receipt never acquires that authority.
      cancelExecution();
      if (executionOwnership === 'owner') {
        await abortRuntimeTurn(sessionId, runtime).catch((error) => {
          logger.warn(`Failed to abort stalled run ${runId}: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
      // The runtime promise may settle later; its handlers above are fenced by
      // complete() and prevent an unhandled rejection or false success.
    } else {
      if (winner.kind === 'terminal' && executionOwnership === 'joined' && winner.receipt.status === 'cancelled') {
        // A joined observer can be cancelled without cancelling the underlying
        // runtime turn. Fence its receipt and response, then release only its
        // own observer/waiter resources.
        complete(new Error('Joined run observer was cancelled'));
        cancelExecution();
      }
      // C2 (contract 1.57.0): post-terminal response fence. The receipt can
      // terminalise by an external decision (abort, delete, run cancel) or by
      // the start watchdog while the runtime adapter never settles its promise
      // — the R2 input shape: terminal receipt, no HTTP response. Bound the
      // remaining wait; on expiry fence the execution (observers detached, Pi
      // turn boundary resolved) and complete from the receipt's outcome.
      if (winner.kind === 'terminal') {
        const settled = await Promise.race([
          execution.then(() => true as const),
          delay(postTerminalSettleMs).then(() => false as const),
        ]);
        if (settled === false) {
          logger.warn(
            `Run ${runId}: receipt terminal (${winner.receipt.status}) but the runtime never handed the dispatch chain back within ${postTerminalSettleMs}ms; fencing execution and responding from the receipt`,
          );
          cancelExecution();
          complete(new RunTransportLostError(winner.receipt.status, winner.receipt.errorCode));
        }
      } else {
        await execution;
      }
    }

    // Wait for agent_end evidence as well as the terminal transition. This
    // handles runtimes whose completion callback wins the event-order race.
    await Promise.all(eventPersistence);
    // Always await the terminal receipt write before notifying any response
    // transport. Otherwise a process crash in this small window could leave a
    // run reported as complete but persisted as merely started.
    let persistenceError: Error | undefined;
    try {
      await persistence;
    } catch (error) {
      persistenceError = error instanceof Error ? error : new Error(String(error));
    }

    try {
      onComplete(persistenceError ?? completionError);
    } catch (callbackError) {
      // A transport callback must not hide the durable terminal outcome or
      // leave executePrompt's promise unresolved.
      logger.errorObject(`Prompt response callback failed for run ${runId}`, callbackError);
    }

    if (persistenceError) throw persistenceError;
    if (executionError) throw executionError;
  }

  /**
   * C2 correction 01: the ONE Pi liveness predicate. Manager `busy`/`streaming`
   * status, the SDK's public `isStreaming` truth (extension-driven and browser
   * turns the manager never saw), or compaction. Every Pi busy decision
   * derives from this single predicate: the pre-dispatch refusal check, the
   * post-reservation re-check, the follow_up queue gate, `evidenceStatus`
   * (GET /sessions/:id `busy`, the sessions list, watch settlement), and the
   * watch-wake dispatch path (via isSessionBusy + piBusyRefusal).
   */
  function piLiveness(entry: RegistryEntry): { busy: boolean; liveTurn: boolean; compacting: boolean } {
    const statusInfo = multiSessionManager.getSessionStatus?.(entry.path);
    // Correction 01 (Luna r1 finding 1): the busy truth is shared with the
    // Internal API quiescence wiring via isPiSessionQuiescent — manager
    // status, the SDK's own streaming truth and compaction, one predicate.
    const busy = !isPiSessionQuiescent(statusInfo);
    const sdkStreaming = statusInfo?.sdkStreaming === true;
    const compacting = statusInfo?.compacting === true;
    return {
      busy,
      // A LIVE runtime turn the queue can drain: a streaming status, or the
      // SDK's own streaming truth. The manager's pre-start `busy` limbo and
      // compaction are busy but NOT live turns (compaction is refused earlier).
      liveTurn: statusInfo?.status === 'streaming' || sdkStreaming,
      compacting,
    };
  }

  function isSessionBusy(entry: RegistryEntry): boolean {
    if (activeDirectDispatchTokens.has(entry.id)) return true;
    if (entry.sdkType === 'claude') return claudeService.isRunning(entry.id);
    if (entry.sdkType === 'opencode') return opencodeService.isRunning(entry.id);
    if (entry.sdkType === 'antigravity') return antigravityService.isRunning(entry.id);
    if (entry.sdkType === 'devin') return devinService?.isRunning(entry.id) ?? false;
    // C2 correction 01: the one liveness predicate — manager busy/streaming,
    // SDK isStreaming truth (extension/browser turns), or compaction. During
    // compaction the runtime refuses every input; during an SDK-streaming turn
    // a plain prompt would be rejected by the SDK. Never accepted-then-lost.
    return piLiveness(entry).busy;
  }

  /**
   * C2 (contract 1.57.0): explicit Pi busy refusals shared by the prompt and
   * watch-wake dispatch paths. Two shapes must never be accepted-then-lost:
   *
   *  - compaction: the runtime refuses every input while compacting, so all
   *    modes are refused with a compaction hint (Retry-After is set by the
   *    callers);
   *  - follow_up without a live turn: a follow_up is a queue acceptance whose
   *    queue drains only when the live turn ends. A busy state with no live
   *    runtime turn (the pre-start limbo, or a stalled turn) would queue the
   *    message behind nothing — refused instead.
   */
  function piBusyRefusal(entry: RegistryEntry, mode: PromptMode): { detail: string } | undefined {
    if (entry.sdkType !== 'pi') return undefined;
    const liveness = piLiveness(entry);
    if (liveness.compacting) {
      return { detail: 'Session is auto-compacting; prompts are refused until compaction completes' };
    }
    // Idle follow_up promotion (contract 1.37-era behaviour) is untouched: the
    // live-turn requirement only constrains QUEUING into a busy session.
    // Manager-idle + SDK-streaming (extension/browser turns) IS a live turn,
    // so it queues (correction 01: the predicate sees it).
    if (mode === 'follow_up' && liveness.busy && !liveness.liveTurn) {
      return { detail: 'Session reports busy with no live runtime turn; follow_up refused because nothing would drain the queue' };
    }
    return undefined;
  }

  /**
   * Contract 1.45.0 Phase 3: resolve a loaded Pi AgentSession for control
   * actions, lazy-loading a registered-but-unloaded session exactly as the
   * dispatch and voice-relay paths do (d27e75cd): subscribe an internal
   * client, re-apply the stored model binding OUTSIDE the model lock
   * (379211d6 — inside the lock self-deadlocks), act, then hand the load back.
   * A session that is already loaded is left untouched.
   */
  async function withLazyLoadedPiAgentSession<T>(
    entry: RegistryEntry,
    fn: (agentSession: NonNullable<ReturnType<typeof multiSessionManager.getAgentSession>>) => Promise<T> | T,
  ): Promise<T> {
    const loaded = multiSessionManager.getAgentSession(entry.path);
    if (loaded) return await fn(loaded);
    await multiSessionManager.subscribeClient(internalClientId, entry.path);
    try {
      const agentSession = multiSessionManager.getAgentSession(entry.path);
      if (!agentSession) {
        throw new Error(`Pi session could not be loaded from ${entry.path}`);
      }
      await ensurePiModelBinding(entry.id, entry, agentSession);
      return await fn(agentSession);
    } finally {
      multiSessionManager.unsubscribeClient(internalClientId, entry.path);
    }
  }

  function chooseDispatchMode(
    runtime: SessionRuntime,
    mode: PromptMode,
    busy: boolean,
    requireActiveTurn: boolean,
    options: { allowSlashPassThrough?: boolean } = {},
  ): { dispatchMode: PromptMode; error?: never } | {
    dispatchMode?: never;
    error: typeof ErrorCode.SESSION_BUSY | typeof ErrorCode.SESSION_NOT_STREAMING;
  } {
    if (mode === 'steer') {
      // Contract 1.37.0: only Pi and the SDK-backed Claude backend have a steer
      // transport. Antigravity (no mid-run join in the agy stdin protocol) and
      // other runtimes refuse with 409 instead of dispatching a doomed steer.
      if (!busy) return { error: ErrorCode.SESSION_NOT_STREAMING };
      return runtime === 'pi' || runtime === 'claude' ? { dispatchMode: 'steer' } : { error: ErrorCode.SESSION_BUSY };
    }
    if (mode === 'follow_up') {
      // Antigravity (stream-json): a mid-turn write queues inside the live agy
      // process and runs as the next turn (live-validated) — same queue
      // semantics as Pi.
      if (busy) return runtime === 'pi' || runtime === 'antigravity' || runtime === 'devin' ? { dispatchMode: 'follow_up' } : { error: ErrorCode.SESSION_BUSY };
      if (requireActiveTurn) return { error: ErrorCode.SESSION_NOT_STREAMING };
      return { dispatchMode: 'prompt' };
    }
    // Contract 1.27.0 (goal function): a Pi extension command resolves inside
    // AgentSession.prompt() BEFORE the streaming guard, so a slash message may
    // pass through on a busy session (mirrors the WebSocket path). Only ever
    // set for runtime==='pi' by the caller.
    if (busy) return options.allowSlashPassThrough ? { dispatchMode: 'prompt' } : { error: ErrorCode.SESSION_BUSY };
    return { dispatchMode: 'prompt' };
  }

  async function handleCommandCodePrompt(
    req: IncomingMessage,
    res: ServerResponse,
    record: CommandCodeInternalSessionRecord,
    body: SendPromptRequest,
  ): Promise<void> {
    const verbosity: Verbosity = body.verbosity || parseVerbosityHeader(req.headers['x-verbosity'] as string | undefined) || 'answers';
    const mode = body.mode ?? 'prompt';
    if (mode === 'steer') {
      sendJson(res, 400, enrichedErrorBody(ErrorCode.UNSUPPORTED_OPERATION, 'Command Code steer is not exposed through the Internal API (use the WebSocket steer path)'));
      return;
    }
    if (body.detach && (verbosity === 'full' || verbosity === 'tasks')) {
      sendJson(res, 400, { error: 'detach=true requires verbosity=answers (non-streaming)', code: ErrorCode.INVALID_REQUEST });
      return;
    }
    const dispatchMode: PromptMode = 'prompt';
    const busy = commandCodeService!.isRunning(record.sessionId) || (await commandCodeService!.getSession(record.sessionId))?.state === 'running';
    if (busy || mode === 'follow_up' && body.requireActiveTurn) {
      res.setHeader('Retry-After', String(admission.snapshot().retryAfterSeconds));
      sendJson(res, 409, enrichedErrorBody(busy ? ErrorCode.SESSION_BUSY : ErrorCode.SESSION_NOT_STREAMING, busy ? 'Session is currently busy' : 'Session does not have an active turn'));
      return;
    }
    const beginInput = {
      sessionId: record.sessionId,
      runtime: 'commandcode' as const,
      executionInstanceId: record.executionInstanceId,
      model: record.modelSelector,
      modelSelector: record.modelSelector,
      effort: record.effort,
      defaultEffort: record.defaultEffort,
      message: body.message,
      mode,
      dispatchMode,
      verbosity,
      detach: body.detach === true,
      requireActiveTurn: body.requireActiveTurn === true,
      idempotencyKey: body.idempotencyKey,
    } as const;
    if (body.idempotencyKey !== undefined) {
      try {
        const existing = await runReceipts.findExistingRun(beginInput);
        if (existing?.kind === 'conflict') {
          sendJson(res, 409, { ...enrichedErrorBody(ErrorCode.IDEMPOTENCY_KEY_CONFLICT, 'Idempotency key was already used for a different prompt'), runId: existing.receipt.runId });
          return;
        }
        if (existing?.kind === 'duplicate') {
          sendJson(res, 200, duplicatePromptResponse(record.sessionId, existing.receipt, body.detach === true));
          return;
        }
      } catch (error) {
        sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, error instanceof Error ? error.message : String(error)));
        return;
      }
    }
    let reservation;
    try {
      reservation = await runReceipts.beginRun(beginInput);
    } catch (error) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : 'Failed to reserve run receipt', code: ErrorCode.INTERNAL_ERROR });
      return;
    }
    if (reservation.kind !== 'created') {
      if (reservation.kind === 'conflict') sendJson(res, 409, { ...enrichedErrorBody(ErrorCode.IDEMPOTENCY_KEY_CONFLICT, 'Idempotency key was already used for a different prompt'), runId: reservation.receipt.runId });
      else sendJson(res, 200, duplicatePromptResponse(record.sessionId, reservation.receipt, body.detach === true));
      return;
    }
    const runId = reservation.receipt.runId;
    let rawLease: { release: () => void };
    try {
      rawLease = await admission.acquire('commandcode', 'P2');
    } catch (error) {
      const capacityError = error instanceof AdmissionCapacityError ? error : new AdmissionCapacityError('global_limit');
      await runReceipts.rejectBeforeDispatch(runId, { status: 'cancelled', errorCode: refusalCode(capacityError) });
      sendAdmissionRefusal(res, capacityError, { runId });
      return;
    }
    let released = false;
    let runtimeDispatchStarted = false;
    const lease = { release: () => { if (released) return; released = true; rawLease.release(); } };
    runReceipts.attachLease(runId, lease);
    try {
      await runReceipts.markStarted(runId);
    } catch (error) {
      await runReceipts.rejectBeforeDispatch(runId, { status: 'failed', errorCode: ErrorCode.INTERNAL_ERROR }).catch(() => undefined);
      logger.errorObject(`Failed to start Command Code run receipt ${runId}`, error);
      sendJson(res, 500, { error: 'Failed to start run', code: ErrorCode.INTERNAL_ERROR, runId });
      return;
    }
    const runContext = { runId, executionInstanceId: record.executionInstanceId };
    if (body.detach) {
      void withCorrelation(runContext, async () => {
        logger.info(`[InternalAPI] Prompt dispatched: runtime=commandcode verbosity=${verbosity} mode=${mode} dispatchMode=${dispatchMode} runId=${runId}`);
        await executePromptWithReceipt(runId, record.sessionId, 'commandcode', body.message, dispatchMode, () => undefined, (error) => {
          if (error) logger.errorObject(`Detached Command Code prompt failed ${record.sessionId} run=${runId}`, error);
        }, lease);
      }).catch((error) => logger.errorObject(`Detached Command Code prompt error for ${record.sessionId} run=${runId}`, error));
      sendJson(res, 202, { sessionId: record.sessionId, runId, detached: true, status: 'accepted', mode, dispatchMode } satisfies DetachedPromptResponse);
      return;
    }
    try {
      await withCorrelation(runContext, async () => {
        logger.info(`[InternalAPI] Prompt dispatched: runtime=commandcode verbosity=${verbosity} mode=${mode} dispatchMode=${dispatchMode} runId=${runId}`);
        if (verbosity === 'full' || verbosity === 'tasks') {
          await handleStreamingPrompt(req, res, record.sessionId, 'commandcode', body.message, verbosity, mode, dispatchMode, runId, lease, 'owner', () => { runtimeDispatchStarted = true; });
        } else {
          await handleAnswersPrompt(res, record.sessionId, 'commandcode', body.message, mode, dispatchMode, runId, lease, 'owner', () => { runtimeDispatchStarted = true; });
        }
      });
    } catch (error) {
      const errorCode = runtimeErrorCode(error instanceof Error ? error : new Error(String(error)), 'commandcode');
      if (runtimeDispatchStarted) {
        await runReceipts.finish(runId, { status: 'failed', errorCode }).catch(() => undefined);
      } else {
        await runReceipts.rejectBeforeDispatch(runId, { status: 'failed', errorCode }).catch(() => undefined);
      }
      if (!res.headersSent) sendJson(res, 500, { error: 'Command Code prompt failed. Inspect evidence using the returned runId.', code: ErrorCode.RUNTIME_ERROR, runId });
    }
  }

  async function handleSendPrompt(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
    // C1 (contract 1.58.2): internal-caller-only handshake. Never populated
    // from the HTTP path (the server calls this with three arguments); lets
    // the goal-control route resolve its acceptance boundary at the pipeline's
    // last pre-dispatch refusal point instead of guessing.
    internal?: { onDispatchAccepted?: () => void },
  ): Promise<void> {
    const body = await readJsonBody<SendPromptRequest>(req);
    if (!body || !body.message) {
      sendJson(res, 400, { error: 'message is required', code: ErrorCode.INVALID_REQUEST });
      return;
    }

    const injectionCheck = detectPromptInjection(body.message);
    if (injectionCheck.recommendation === 'block') {
      sendJson(res, 400, enrichedErrorBody(ErrorCode.PROMPT_INJECTION, 'Prompt contains potentially malicious content'));
      return;
    }

    const verbosity: Verbosity = body.verbosity || parseVerbosityHeader(req.headers['x-verbosity'] as string | undefined) || 'answers';
    const mode = body.mode ?? 'prompt';
    if (mode !== 'prompt' && mode !== 'follow_up' && mode !== 'steer') {
      sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'mode must be prompt, follow_up, or steer'));
      return;
    }

    // C4 (contract 1.53.0): optional per-dispatch preflight. Shape is refused
    // before any lookup; the check itself runs once the target runtime is
    // known (below) so tools resolve on that runtime's child PATH. The session
    // cwd is not re-checked here (it was validated at create).
    const pendingPreflightSpec = body.preflight !== undefined
      ? (() => {
          const specParse = preflightSpecSchema.safeParse(body.preflight);
          if (!specParse.success) {
            sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'preflight must be an object with optional `paths` (absolute) and `tools` (bare names) string arrays'));
            return undefined;
          }
          return specParse.data;
        })()
      : undefined;
    if (body.preflight !== undefined && pendingPreflightSpec === undefined) return;

    const commandCodeEntry = await commandCodeService?.findSession(sessionId);
    if (commandCodeEntry) {
      // C4 (correction 01): runtime-aware preflight execution before the
      // Command Code dispatch (still before any receipt/runtime work).
      if (pendingPreflightSpec) {
        const ccPreflight = await runDispatchPreflight({
          paths: pendingPreflightSpec.paths,
          tools: pendingPreflightSpec.tools,
          pathEnv: runtimeChildPathEnv('commandcode'),
        });
        if (!ccPreflight.ok) {
          sendJson(res, 400, {
            ...enrichedErrorBody(ErrorCode.PREFLIGHT_FAILED, formatPreflightProblem(ccPreflight)),
            failures: ccPreflight.failures,
          });
          return;
        }
      }
      const requestId = getCorrelationContext()?.requestId ?? newRequestId();
      await withCorrelation({ requestId, sessionId, runtime: 'commandcode' }, async () => {
        await handleCommandCodePrompt(req, res, commandCodeEntry, body);
      });
      return;
    }

    const entry = await getNonCommandCodeRegistryEntry(sessionId);
    if (!entry) {
      sendJson(res, 404, enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, 'Session not found'));
      return;
    }

    // Contract 1.29.0: steer is available for Pi and Claude (SDK backend).
    // Other runtimes keep the contracted UNSUPPORTED_OPERATION rejection.
    const steerCapable = entry.sdkType === 'pi' || entry.sdkType === 'claude';
    if (mode === 'steer' && !steerCapable) {
      sendJson(res, 400, enrichedErrorBody(ErrorCode.UNSUPPORTED_OPERATION, `Prompt mode '${mode}' is not supported for ${entry.sdkType}`));
      return;
    }

    // Contract 1.38.0: antigravity has no slash layer — `/goal …` typed at the
    // prompt boundary is goal control, not a model prompt. It resolves even on
    // a busy session because control never needs the runtime process.
    if (entry.sdkType === 'antigravity') {
      const agyGoalCmd = parseAgyGoalCommand(body.message);
      if (agyGoalCmd) {
        await handleAgyGoalPromptControl(res, sessionId, entry, agyGoalCmd);
        return;
      }
    }

    // Contract 1.68.0: devin mirrors antigravity — `/goal …` at the prompt
    // boundary is goal control, even while busy.
    if (entry.sdkType === 'devin') {
      const devinGoalCmd = parseDevinGoalCommand(body.message);
      if (devinGoalCmd) {
        await handleDevinGoalPromptControl(res, sessionId, entry, devinGoalCmd);
        return;
      }
    }

    const runtime = entry.sdkType;

    // C4 (contract 1.53.0): runtime-aware preflight execution — before any
    // receipt, admission decision or runtime call (correction 01: tools
    // resolve on THIS runtime's child PATH).
    if (pendingPreflightSpec) {
      const promptPreflight = await runDispatchPreflight({
        paths: pendingPreflightSpec.paths,
        tools: pendingPreflightSpec.tools,
        pathEnv: runtimeChildPathEnv(runtime),
      });
      if (!promptPreflight.ok) {
        sendJson(res, 400, {
          ...enrichedErrorBody(ErrorCode.PREFLIGHT_FAILED, formatPreflightProblem(promptPreflight)),
          failures: promptPreflight.failures,
        });
        return;
      }
    }

    // Contract 1.45.0 Phase 4b: ownership gate BEFORE any receipt/admission/
    // runtime call — a live foreign owner refuses 409 with no run created; a
    // dead owner triggers dispose→rehydrate recovery.
    if (runtime === 'pi') {
      const gate = await resolvePiOwnershipGate(entry);
      if (!gate.ok) {
        sendJson(res, 409, gate.response);
        return;
      }
    }

    // Fail-closed BEFORE any receipt/admission/runtime call: a disabled OpenCode
    // must reject with the contracted error, not proceed to dispatch (which
    // spawn/attaches via ensureServer) or leave a started receipt behind.
    if (runtime === 'opencode' && !opencodeService.isEnabled()) {
      sendJson(res, 503, enrichedErrorBody(ErrorCode.OPENCODE_UNAVAILABLE, 'OpenCode runtime is disabled (OPENCODE_ENABLED=false)'));
      return;
    }

    // Stamp a per-prompt correlation id on every log line emitted during this
    // prompt's lifecycle (requestId + sessionId + runtime), so an agent can
    // `grep <requestId>` to reconstruct the whole causal chain in one pass.
    const requestId = getCorrelationContext()?.requestId ?? newRequestId();
    await withCorrelation({ requestId, sessionId, runtime: entry.sdkType }, async () => {
      if (body.detach && (verbosity === 'full' || verbosity === 'tasks')) {
        sendJson(res, 400, {
          error: 'detach=true requires verbosity=answers (non-streaming)',
          code: ErrorCode.INVALID_REQUEST,
        });
        return;
      }

      // Idempotent replay precedes liveness checks: a retry must recover its
      // accepted receipt even while that same run keeps the runtime busy.
      if (body.idempotencyKey !== undefined) {
        const replayInput = {
          sessionId,
          runtime,
          executionInstanceId: resolveExecutionInstanceId(entry),
          model: currentRunModel(entry),
          modelSelector: modelSelectorForEntry(entry),
          message: body.message,
          mode,
          verbosity,
          detach: body.detach === true,
          requireActiveTurn: body.requireActiveTurn === true,
          idempotencyKey: body.idempotencyKey,
        } as const;
        try {
          const existing = await runReceipts.findExistingRun(replayInput);
          if (existing?.kind === 'conflict') {
            sendJson(res, 409, {
              ...enrichedErrorBody(ErrorCode.IDEMPOTENCY_KEY_CONFLICT, 'Idempotency key was already used for a different prompt'),
              runId: existing.receipt.runId,
            });
            return;
          }
          if (existing?.kind === 'duplicate') {
            sendJson(res, 200, duplicatePromptResponse(sessionId, existing.receipt, body.detach === true));
            return;
          }
        } catch (error) {
          if (error instanceof IdempotencyKeyValidationError) {
            sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, error.message));
            return;
          }
          logger.errorObject('Failed to inspect run receipt', error);
          sendJson(res, 500, { error: 'Failed to inspect run receipt', code: ErrorCode.INTERNAL_ERROR });
          return;
        }
      }

      const providerPolicyError = executionPolicyError(entry);
      if (providerPolicyError) {
        sendExecutionPolicyError(res, providerPolicyError);
        return;
      }

      // C2 (contract 1.57.0): explicit Pi busy refusals before any mode
      // resolution — compaction refuses every mode (the runtime accepts no
      // input while compacting), and a follow_up without a live turn is
      // refused instead of queued behind nothing. Never accepted-then-lost.
      const busyRefusal = piBusyRefusal(entry, mode);
      if (busyRefusal) {
        res.setHeader('Retry-After', String(admission.snapshot().retryAfterSeconds));
        sendJson(res, 409, enrichedErrorBody(ErrorCode.SESSION_BUSY, busyRefusal.detail));
        return;
      }

      // Contract 1.27.0 (goal function): Pi extension commands pass through on a
      // busy session — AgentSession.prompt() resolves commands before its
      // streaming guard, exactly like the browser WebSocket path. This is what
      // makes `/goal pause-now` usable mid-run from the Internal API.
      // Detached dispatch keeps the historical refusal (a detached slash command
      // on a busy session has no defined command-boundary semantics yet).
      const piSlashPassThrough = runtime === 'pi'
        && mode === 'prompt'
        && body.detach !== true
        && /^\s*\//.test(body.message.trimStart())
        && isSessionBusy(entry);

      let dispatchMode: PromptMode;
      try {
        const decision = chooseDispatchMode(runtime, mode, isSessionBusy(entry), body.requireActiveTurn === true, { allowSlashPassThrough: piSlashPassThrough });
        if (decision.error) {
          if (decision.error === ErrorCode.SESSION_BUSY) {
            res.setHeader('Retry-After', String(admission.snapshot().retryAfterSeconds));
          }
          sendJson(res, 409, enrichedErrorBody(
            decision.error,
            decision.error === ErrorCode.SESSION_BUSY
              ? 'Session is currently busy'
              : 'Session does not have an active turn',
          ));
          return;
        }
        dispatchMode = decision.dispatchMode;
      } catch (error) {
        logger.errorObject('Failed to inspect session state', error);
        sendJson(res, 500, { error: 'Failed to inspect session state', code: ErrorCode.INTERNAL_ERROR });
        return;
      }

      // Contract 1.61.0: a new turn on a profile at its cap is refused before
      // any run receipt exists. Steer / queued follow-up join a live turn and
      // are exempt.
      if (dispatchMode === 'prompt' && !piSlashPassThrough) {
        const full = profileCapacityFull(entry);
        if (full) {
          sendProfileCapacityRefusal(res, full);
          return;
        }
      }

      const beginInput = {
        sessionId,
        runtime,
        executionInstanceId: resolveExecutionInstanceId(entry),
        model: currentRunModel(entry),
        modelSelector: modelSelectorForEntry(entry),
        message: body.message,
        mode,
        dispatchMode,
        verbosity,
        detach: body.detach === true,
        requireActiveTurn: body.requireActiveTurn === true,
        idempotencyKey: body.idempotencyKey,
        ...(runtime === 'pi' && config.validationMode
          ? { phase7Shadow: classifyPhase7PiShadow({ sessionId, message: body.message }) }
          : {}),
      } as const;

      // Claim a new-turn slot synchronously before the first reservation await.
      // This is the route's monotonic per-session turn token.
      let directClaim = dispatchMode === 'prompt' && !piSlashPassThrough ? claimDirectDispatch(sessionId) : undefined;
      if (dispatchMode === 'prompt' && !directClaim && !piSlashPassThrough) {
        res.setHeader('Retry-After', String(admission.snapshot().retryAfterSeconds));
        sendJson(res, 409, enrichedErrorBody(ErrorCode.SESSION_BUSY, 'Session is currently busy'));
        return;
      }

      let reservation;
      try {
        reservation = await runReceipts.beginRun(beginInput);
      } catch (error) {
        directClaim?.release();
        if (error instanceof IdempotencyKeyValidationError) {
          sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, error.message));
          return;
        }
        logger.errorObject('Failed to reserve run receipt', error);
        sendJson(res, 500, { error: 'Failed to reserve run receipt', code: ErrorCode.INTERNAL_ERROR });
        return;
      }

      if (reservation.kind !== 'created') {
        directClaim?.release();
        if (reservation.kind === 'conflict') {
          sendJson(res, 409, {
            ...enrichedErrorBody(ErrorCode.IDEMPOTENCY_KEY_CONFLICT, 'Idempotency key was already used for a different prompt'),
            runId: reservation.receipt.runId,
          });
        } else {
          sendJson(res, 200, duplicatePromptResponse(sessionId, reservation.receipt, body.detach === true));
        }
        return;
      }

      const runId = reservation.receipt.runId;
      if (reservation.receipt.phase7Shadow) logPhase7Shadow(runId, reservation.receipt.phase7Shadow);

      // Native Pi follow-up is queue acceptance, not a separately correlated
      // turn. Persist queued before calling the SDK and never attach this run to
      // the predecessor's agent_end. Antigravity follow-ups are NOT server-side
      // queued: the write-through into the live agy stdin stream happens in the
      // runtime execution switch below, and the run completes with its turn.
      if (dispatchMode === 'follow_up' && runtime === 'pi') {
        try {
          await runReceipts.markQueued(runId);
          await queuePiFollowUp(sessionId, body.message, runId);
          sendJson(res, 202, {
            sessionId,
            runId,
            detached: body.detach === true,
            status: 'accepted',
            mode,
            dispatchMode,
          });
        } catch (error) {
          const providerError = isExecutionPolicyError(error) ? error : undefined;
          await runReceipts.finish(runId, {
            status: 'failed',
            errorCode: providerError ? providerError.code : ErrorCode.RUNTIME_ERROR,
          });
          if (providerError) sendExecutionPolicyError(res, providerError);
          else sendJson(res, 500, { error: 'Runtime prompt failed', code: ErrorCode.RUNTIME_ERROR, runId });
        }
        return;
      }

      // Re-check runtime liveness after reservation. Ignore our own process-local
      // claim; only the runtime state can reveal an external/browser race here.
      let runtimeBusyAfterReservation: boolean;
      try {
        runtimeBusyAfterReservation = runtime === 'claude'
          ? claudeService.isRunning(sessionId)
          : runtime === 'opencode'
            ? opencodeService.isRunning(sessionId)
            : runtime === 'antigravity'
              ? antigravityService.isRunning(sessionId)
              : runtime === 'devin'
                ? (devinService?.isRunning(sessionId) ?? false)
              : (() => {
                  // C2 correction 01: the one liveness predicate, so an
                  // SDK-streaming extension/browser turn the manager never
                  // saw also refuses a second plain prompt here.
                  return piLiveness(entry).busy;
                })();
      } catch (error) {
        directClaim?.release();
        await runReceipts.rejectBeforeDispatch(runId, { status: 'failed', errorCode: ErrorCode.INTERNAL_ERROR });
        logger.errorObject(`Failed to re-check session state for run ${runId}`, error);
        sendJson(res, 500, { error: 'Failed to verify session state', code: ErrorCode.INTERNAL_ERROR, runId });
        return;
      }
      if (dispatchMode === 'prompt' && runtimeBusyAfterReservation && !piSlashPassThrough) {
        directClaim?.release();
        await runReceipts.rejectBeforeDispatch(runId, { status: 'cancelled', errorCode: ErrorCode.SESSION_BUSY });
        res.setHeader('Retry-After', String(admission.snapshot().retryAfterSeconds));
        sendJson(res, 409, { ...enrichedErrorBody(ErrorCode.SESSION_BUSY, 'Session is currently busy'), runId });
        return;
      }

      // A busy steer joins the already-running runtime turn. It still gets a
      // request receipt, but it must not acquire a second execution permit. Its
      // short delivery operation is bounded by withControlLane() inside the
      // runtime adapter path; the receipt remains attached to the joined turn's
      // terminal boundary for caller-visible continuation evidence.
      const joinedExecution = dispatchMode === 'steer';
      let rawAdmissionLease: { release: () => void } | undefined;
      if (!joinedExecution || !admission.snapshot().controlAvailable) {
        try {
          // Joining avoids a heavy execution reservation, not the emergency
          // memory floor which bounds all control work.
          if (joinedExecution) throw new AdmissionCapacityError('memory_pressure');
          rawAdmissionLease = await admission.acquire(runtime, 'P2');
        } catch (error) {
          directClaim?.release();
          const capacityError = error instanceof AdmissionCapacityError ? error : new AdmissionCapacityError('global_limit');
          await runReceipts.rejectBeforeDispatch(runId, { status: 'cancelled', errorCode: refusalCode(capacityError) });
          // Pressure refusals (memory/pid/host/heap/lag) and draining are 503
          // service-unavailable — the server cannot safely service the turn.
          // Capacity refusals (global/runtime limit) are 429 — retryable
          // admission throttling. Both carry ADMISSION_CAPACITY_EXHAUSTED + reason.
          sendAdmissionRefusal(res, capacityError, { runId });
          return;
        }
      }
      let leaseReleased = false;
      const admissionLease = {
        // Slash pass-through owns no turn: -1 never matches a claimed token, so
        // the in-flight run's agent_end cannot complete this receipt early; the
        // documented_handler_return branch terminates it at the command boundary.
        turnToken: directClaim?.token ?? (piSlashPassThrough ? -1 : undefined),
        release: () => {
          if (leaseReleased) return;
          leaseReleased = true;
          rawAdmissionLease?.release();
          directClaim?.release();
          directClaim = undefined;
        },
      };
      if (!joinedExecution) runReceipts.attachLease(runId, admissionLease);
      // Lane A (W1): the ordinary route marked `queued` for Pi only, so a Devin
      // follow-up fell through to `markStarted` and suffered the same false
      // NEVER_STARTED as the wake path (audit §2A: "correct on BOTH wake and
      // ordinary dispatch paths"). A Devin follow-up here is queue acceptance;
      // the service's awaited dequeue barrier stamps `started` later.
      const devinQueued = runtime === 'devin' && dispatchMode === 'follow_up';
      try {
        if (devinQueued) await runReceipts.markQueued(runId);
        else await runReceipts.markStarted(runId);
      } catch (error) {
        await runReceipts.rejectBeforeDispatch(runId, { status: 'failed', errorCode: ErrorCode.INTERNAL_ERROR }).catch(() => undefined);
        logger.errorObject(`Failed to start run receipt ${runId}`, error);
        sendJson(res, 500, { error: 'Failed to start run', code: ErrorCode.INTERNAL_ERROR, runId });
        return;
      }
      // C1 (contract 1.58.2): every pre-dispatch refusal (busy, admission,
      // reservation, receipt) is answered above this line; from here the run
      // receipt is started and the runtime dispatch is about to begin. This is
      // the acceptance boundary internal callers wait on.
      internal?.onDispatchAccepted?.();

      let runtimeDispatchStarted = false;
      return withCorrelation({
        runId,
        executionInstanceId: beginInput.executionInstanceId,
      }, async () => {
        logger.info(`[InternalAPI] Prompt dispatched: runtime=${runtime} verbosity=${verbosity} mode=${mode} dispatchMode=${dispatchMode} runId=${runId}`);

        if (body.detach) {
        void executePromptWithReceipt(
          runId,
          sessionId,
          runtime,
          body.message,
          dispatchMode,
          () => { /* progress events flow to the broker inside executePrompt */ },
          (err) => {
            if (err) logger.errorObject(`Detached prompt failed for ${sessionId} run=${runId}`, err);
          },
          admissionLease,
          joinedExecution ? 'joined' : 'owner',
        ).catch((error) => {
          logger.errorObject(`Detached prompt error for ${sessionId} run=${runId}`, error);
        });
        sendJson(res, 202, { sessionId, runId, detached: true, status: 'accepted', mode, dispatchMode } satisfies DetachedPromptResponse);
        return;
      }

      try {
        if (verbosity === 'full' || verbosity === 'tasks') {
          await handleStreamingPrompt(req, res, sessionId, runtime, body.message, verbosity, mode, dispatchMode, runId, admissionLease, joinedExecution ? 'joined' : 'owner', () => { runtimeDispatchStarted = true; });
          return;
        }

        await handleAnswersPrompt(res, sessionId, runtime, body.message, mode, dispatchMode, runId, admissionLease, joinedExecution ? 'joined' : 'owner', () => { runtimeDispatchStarted = true; });
      } catch (err) {
        const providerError = isExecutionPolicyError(err) ? err : undefined;
        // executePromptWithReceipt normally terminalizes before rejecting. This
        // defensive finalizer covers failures in response/stream setup that can
        // occur after markStarted but before the runtime is invoked.
        const errorCode = providerError ? providerError.code : runtimeErrorCode(err instanceof Error ? err : new Error(String(err)), runtime);
        if (runtimeDispatchStarted) {
          await runReceipts.finish(runId, { status: 'failed', errorCode }).catch(() => undefined);
        } else {
          await runReceipts.rejectBeforeDispatch(runId, { status: 'failed', errorCode }).catch(() => undefined);
        }
        logger.errorObject('Prompt failed', err);
          if (!res.headersSent) {
            if (providerError) sendExecutionPolicyError(res, providerError);
            else {
              sendJson(res, 500, {
                error: 'Runtime prompt failed. Inspect diagnostics using the returned runId.',
                code: runtimeErrorCode(err instanceof Error ? err : new Error(String(err)), runtime),
                runId,
              });
            }
          }
        }
      });
    });
  }

  async function handleAnswersPrompt(
    res: ServerResponse,
    sessionId: string,
    runtime: SessionRuntime,
    message: string,
    mode: PromptMode,
    dispatchMode: PromptMode,
    runId: string,
    admissionLease: { release: () => void },
    executionOwnership: ExecutionOwnership = 'owner',
    onExecutionStart?: () => void,
  ): Promise<void> {
    const collector = createEventCollector();

    onExecutionStart?.();
    await executePromptWithReceipt(
      runId,
      sessionId,
      runtime,
      message,
      dispatchMode,
      (event) => {
        collectAnswerEvent(collector, event);
      },
      (error) => {
        if (error) collector.error = error;
        collector.complete = true;
      },
      admissionLease,
      executionOwnership,
    );

    if (collector.error) {
      const busy = isRuntimeAlreadyRunningError(collector.error);
      const errorCode = busy ? ErrorCode.SESSION_BUSY : runtimeErrorCode(collector.error, runtime);
      if (busy) res.setHeader('Retry-After', String(admission.snapshot().retryAfterSeconds));
      const status = busy ? 409 : errorCode === ErrorCode.COMMANDCODE_RATE_LIMITED ? 429 : errorCode === ErrorCode.COMMANDCODE_AUTH_REQUIRED || errorCode === ErrorCode.COMMANDCODE_CREDITS ? 503 : errorCode === ErrorCode.COMMANDCODE_NETWORK_FAILURE || errorCode === ErrorCode.COMMANDCODE_PROVIDER_FAILURE || errorCode === ErrorCode.COMMANDCODE_PROTOCOL_ERROR || errorCode === ErrorCode.COMMANDCODE_NO_RESPONSE ? 502 : 500;
      sendJson(res, status, {
        error: busy ? 'Session is currently busy' : 'Runtime prompt failed. Inspect diagnostics using the returned runId.',
        code: errorCode,
        runId,
      });
      return;
    }

    logger.info(`[InternalAPI] Prompt turn complete: runtime=${runtime} runId=${runId} chars=${collector.textParts.join('').length}`);

    sendJson(res, 200, {
      sessionId,
      runId,
      messageId: collector.lastMessageId,
      content: collector.textParts.join(''),
      tokens: collector.usage,
      turnComplete: true,
      mode,
      dispatchMode,
    } satisfies PromptResponse);
  }

  async function handleStreamingPrompt(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
    runtime: SessionRuntime,
    message: string,
    verbosity: Verbosity,
    mode: PromptMode,
    dispatchMode: PromptMode,
    runId: string,
    admissionLease: { release: () => void },
    executionOwnership: ExecutionOwnership = 'owner',
    onExecutionStart?: () => void,
  ): Promise<void> {
    res.setHeader('X-Run-Id', runId);
    const sse = createSSEStream(res);
    let turnCompleted = false;
    let disconnectHandled = false;

    const handleClientDisconnect = (): void => {
      // A normal SSE completion also closes the response. Only cancel/abort
      // when the turn has not delivered its terminal callback yet.
      if (turnCompleted || res.writableEnded || disconnectHandled) return;
      disconnectHandled = true;
      void (async () => {
        try {
          // Lane A (W1): a QUEUED run has no execution authority. Cancelling it
          // must remove only its own queue item — never clear the session's queue
          // or abort the unrelated turn that happens to be running. Before this,
          // a disconnect on a waiting follow-up called `devinService.abort()`,
          // which cancels the live client turn AND every queued neighbour
          // (audit/critique finding 1: the "broad queue clear" the brief forbids).
          const queuedDevin = runtime === 'devin' && runReceipts.get(runId)?.status === 'queued';
          if (queuedDevin) {
            const removal = devinService?.cancelQueuedItem(sessionId, runId) ?? 'unknown';
            if (removal === 'removed') {
              await runReceipts.markItemRemoved(runId);
            } else if (removal === 'unknown') {
              // Neither proven run nor proven removed: say exactly that.
              await runReceipts.markItemUnconfirmed(runId, 'queue_state_unknown');
            }
            // `dispatched`: the item is now the live turn, so the ordinary
            // cancel path below owns it on a later close.
            return;
          }
          const cancelled = await runReceipts.cancelRun(runId);
          // Completion may win the race while the client connection closes.
          // Never abort a runtime after its receipt became terminal.
          if (cancelled?.status !== 'cancelled') return;
          // A joined steer is an observer of another request's turn. Closing
          // this transport cancels only the observer receipt; explicit session
          // abort remains the separate operation that may stop the runtime.
          if (executionOwnership === 'joined') return;
          if (runtime === 'commandcode') {
            await commandCodeService?.abort(sessionId);
          } else if (runtime === 'claude') {
            claudeService.abort(sessionId);
          } else if (runtime === 'opencode') {
            opencodeService.abort(sessionId);
          } else if (runtime === 'antigravity') {
            antigravityService.abort(sessionId);
          } else if (runtime === 'devin') {
            devinService?.abort(sessionId);
          } else {
            const entry = await getNonCommandCodeRegistryEntry(sessionId);
            const agentSession = entry ? multiSessionManager.getAgentSession(entry.path) : undefined;
            await agentSession?.abort().catch(() => { /* non-fatal */ });
          }
        } catch (error) {
          logger.warn(`Streaming disconnect cleanup failed for run ${runId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      })();
    };

    res.on('close', handleClientDisconnect);
    req.on('aborted', handleClientDisconnect);

    onExecutionStart?.();
    await executePromptWithReceipt(
      runId,
      sessionId,
      runtime,
      message,
      dispatchMode,
      (event) => {
        if (verbosity === 'full') {
          writeFullEvent(sse.write, event);
        } else {
          writeTaskEvent(sse.write, event);
        }
      },
      (error) => {
        turnCompleted = true;
        if (error) {
          sse.error(error.message);
        } else {
          sse.complete({ sessionId, turnComplete: true, mode, dispatchMode });
        }
      },
      admissionLease,
      executionOwnership,
    );
  }

  async function handleAbort(
    _req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
  ): Promise<void> {
    try {
      const commandCodeEntry = await commandCodeService?.findSession(sessionId);
      if (commandCodeEntry) {
        await runReceipts.cancelSession(commandCodeEntry.sessionId);
        await commandCodeService!.abort(commandCodeEntry.sessionId);
        sendJson(res, 200, { success: true });
        return;
      }
      const entry = await getNonCommandCodeRegistryEntry(sessionId);
      if (!entry) {
        sendJson(res, 404, enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, 'Session not found'));
        return;
      }

      // Lane A (W1): explicit session abort keeps its broad semantics (it stops
      // the live turn AND clears the queue). What changes is that the queued
      // items are now settled HONESTLY: they were provably removed before
      // dispatch, so each is recorded as proven non-execution instead of a
      // generic cancellation with unknown delivery. Capture them first — the
      // abort clears the queue synchronously — then record the removal.
      const queuedBeforeAbort = entry.sdkType === 'devin'
        ? runReceipts.listBySession(sessionId).filter((receipt) => receipt.status === 'queued')
        : [];
      if (entry.sdkType === 'devin') devinService?.abort(sessionId);
      for (const receipt of queuedBeforeAbort) {
        await runReceipts.markItemRemoved(receipt.runId).catch(() => undefined);
      }

      await runReceipts.cancelSession(sessionId);

      if (entry.sdkType === 'claude') {
        claudeService.abort(sessionId);
      } else if (entry.sdkType === 'opencode') {
        opencodeService.abort(sessionId);
      } else if (entry.sdkType === 'antigravity') {
        antigravityService.abort(sessionId);
      } else if (entry.sdkType === 'devin') {
        // Already aborted above, before the queued receipts were classified.
      } else {
        const agentSession = multiSessionManager.getAgentSession(entry.path);
        if (agentSession) {
          await agentSession.abort();
        }
      }

      sendJson(res, 200, { success: true });
    } catch (err) {
      logger.errorObject('Abort failed', err);
      sendJson(res, 500, { error: 'Failed to abort session', code: ErrorCode.INTERNAL_ERROR });
    }
  }

  // ── Contract 1.40.0: session adoption ────────────────────────────────────

  interface AdoptionLinkResult {
    childSessionId: string;
    parentSessionId: string;
    runtime: string;
    /** Contract 1.63.0 (correction round 1): echo of the linkage source on the
     *  adopt responses — "declared" for a native-marked parent, "header" for
     *  a header-sourced managed adoption. */
    parentSource?: 'header' | 'declared';
  }

  /** Resolve a session by id or, failing that, by session path (parents may be
   *  addressed either way, matching create-time linkage resolution). */
  async function resolveRegistrySession(idOrPath: string) {
    return (await sessionRegistry.get(idOrPath)) ?? (await sessionRegistry.getByPath(idOrPath));
  }

  /** Shared adoption core: validate child+parent, guard cycles, patch the
   *  registry linkage, fan out `child_dispatched` to the parent's broker key
   *  and browser surface. Returns either the link result or the error to send.
   *  Contract 1.63.0 (step 1i.2 B): with `parentKind: "native"` the parent is
   *  an opaque native session id that must NOT resolve to a registry session —
   *  it is persisted as parentSource "declared" with no fan-out (a native
   *  parent has no broker key). Correction round 1: the native branch
   *  re-validates the id with nativeParentIdSchema (defence in depth — the
   *  route schemas reject non-opaque values first), and a header-sourced
   *  managed adoption (`opts.parentSource: "header"`) persists and echoes its
   *  source. */
  async function adoptRegisteredSession(
    childId: string,
    parentIdOrPath: string,
    opts: { alias?: string; role?: string; parentKind?: 'native'; parentSource?: 'header' } = {},
  ): Promise<{ ok: true; result: AdoptionLinkResult } | { ok: false; status: 400 | 404; body: Record<string, unknown> }> {
    const child = await resolveRegistrySession(childId);
    if (!child) {
      return { ok: false, status: 404, body: enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, `Child session not found: ${childId}`) };
    }
    if (opts.parentKind === 'native') {
      const nativeParentId = parentIdOrPath.trim();
      // Belt and braces (correction round 1, review finding 1): no unvalidated
      // string may ever reach patchSessionMeta as a declared parent. The
      // route schemas reject non-opaque body values first; this guard makes
      // the native branch safe regardless of how it is reached.
      if (!nativeParentIdSchema.safeParse(nativeParentId).success) {
        return { ok: false, status: 400, body: enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'parentSessionId must be a bare opaque native id (no path separators) when parentKind is "native"') };
      }
      if (child.id === nativeParentId) {
        return { ok: false, status: 400, body: enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'A session cannot adopt itself as a child') };
      }
      // No ancestor cycle walk is possible through a native-declared parent:
      // it is not a registry entry, so no chain can pass through it.
      await sessionRegistry.patchSessionMeta(child.id, { parentSessionId: nativeParentId, parentSource: 'declared' });
      logger.info(`[SessionAdoption] ${child.id} (${child.sdkType}) adopted under native parent ${nativeParentId}${opts.alias ? ` as '${opts.alias}'` : ''}`);
      return {
        ok: true,
        result: {
          childSessionId: child.id,
          parentSessionId: nativeParentId,
          runtime: child.sdkType,
          parentSource: 'declared',
        },
      };
    }
    const parent = await resolveRegistrySession(parentIdOrPath);
    if (!parent) {
      return { ok: false, status: 404, body: enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, `Parent session not found: ${parentIdOrPath}`) };
    }
    if (child.id === parent.id) {
      return { ok: false, status: 400, body: enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'A session cannot adopt itself as a child') };
    }
    // Cycle guard: refuse when the child already sits on the parent's ancestor
    // chain (bounded walk; linkage is display-only so chains are short).
    let ancestor = parent;
    for (let depth = 0; depth < 32 && ancestor.parentSessionId; depth += 1) {
      if (ancestor.parentSessionId === child.id) {
        return { ok: false, status: 400, body: enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'Adoption refused: it would create a parent cycle') };
      }
      const next = await resolveRegistrySession(ancestor.parentSessionId);
      if (!next) break;
      ancestor = next;
    }

    await sessionRegistry.patchSessionMeta(child.id, { parentSessionId: parent.id, ...(opts.parentSource ? { parentSource: opts.parentSource } : {}) });

    const card = buildChildDispatchedCard({
      childSessionId: child.id,
      runtime: child.sdkType,
      model: child.model,
      cwd: child.cwd,
      parentSessionId: parent.id,
      ...(opts.alias ? { label: opts.alias } : {}),
    });
    const timestamp = Date.now();
    try {
      broker.publish(brokerKeyFor(parent.sdkType, parent.path, parent.id), { type: 'child_dispatched', timestamp, data: { sessionId: parent.id, child: card } } as NormalizedEvent);
    } catch { /* non-fatal: browser surface still notified below */ }
    try {
      onBrowserMessage?.({ type: 'child_dispatched', sessionId: parent.id, child: card });
    } catch { /* non-fatal */ }
    try {
      await childLinks.linkChild(
        { sessionId: child.id, sessionPath: child.path, runtime: child.sdkType, model: card.model },
        { parentSessionId: parent.id, parentBrokerKey: brokerKeyFor(parent.sdkType, parent.path, parent.id), parentSdkType: parent.sdkType },
      );
    } catch { /* non-fatal: terminal-turn fan-out is best-effort */ }

    logger.info(`[SessionAdoption] ${child.id} (${child.sdkType}) adopted under parent ${parent.id}${opts.alias ? ` as '${opts.alias}'` : ''}`);
    return {
      ok: true,
      result: {
        childSessionId: child.id,
        parentSessionId: parent.id,
        runtime: child.sdkType,
        ...(opts.parentSource ? { parentSource: opts.parentSource } : {}),
      },
    };
  }

  /** Contract 1.63.0 (correction round 1): adopt-parent precedence mirroring
   *  the create path (linkChildFromRequest). The native marker is BODY-scoped:
   *  a resolvable X-Parent-Session wins as a managed, header-sourced adoption
   *  (full child_dispatched fan-out, native mark ignored); an unresolvable
   *  header falls through to the native-marked BODY value; an unresolvable
   *  explicit value with no native-marked body keeps the 1.40.0 404. */
  async function resolveAdoptParent(
    req: IncomingMessage,
    body: { parentSessionId?: string; parentKind?: 'native' },
  ): Promise<
    | { kind: 'managed'; parentId: string; parentSource?: 'header' }
    | { kind: 'native'; parentId: string }
    | { kind: 'error'; status: 400 | 404; body: Record<string, unknown> }
  > {
    const headerValue = (req.headers['x-parent-session'] as string | undefined)?.trim();
    const bodyParentId = body.parentSessionId?.trim();
    if (headerValue) {
      const viaHeader = await resolveRegistrySession(headerValue);
      if (viaHeader) return { kind: 'managed', parentId: viaHeader.id, parentSource: 'header' };
      if (bodyParentId && body.parentKind === 'native') return { kind: 'native', parentId: bodyParentId };
      // 1.40.0 behaviour: an unresolvable explicit value is a 404 (the
      // unmarked body value is never tried — header wins).
      return { kind: 'error', status: 404, body: enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, `Parent session not found: ${headerValue}`) };
    }
    if (bodyParentId) {
      return body.parentKind === 'native' ? { kind: 'native', parentId: bodyParentId } : { kind: 'managed', parentId: bodyParentId };
    }
    return { kind: 'error', status: 400, body: enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'parentSessionId (body) or X-Parent-Session (header) is required') };
  }

  /** POST /api/v1/sessions/:id/adopt — link an existing registered session under
   *  a parent. Parent from the X-Parent-Session header or body parentSessionId. */
  async function handleAdoptSession(
    req: IncomingMessage,
    res: ServerResponse,
    childId: string,
  ): Promise<void> {
    let raw: unknown = {};
    try {
      raw = (await readJsonBody<unknown>(req)) ?? {};
    } catch {
      raw = {};
    }
    const parsed = adoptSessionBodySchema.safeParse(raw);
    if (!parsed.success) {
      sendJson(res, 400, {
        error: parsed.error.issues[0]?.message ?? 'Invalid request body',
        code: ErrorCode.INVALID_REQUEST,
        details: parsed.error.issues,
      });
      return;
    }
    const body = parsed.data;
    // Correction round 1: create-path precedence — the native marker is
    // body-scoped and a resolvable header wins as a managed adoption.
    const resolved = await resolveAdoptParent(req, body);
    if (resolved.kind === 'error') {
      sendJson(res, resolved.status, resolved.body);
      return;
    }
    const outcome = await adoptRegisteredSession(childId, resolved.parentId, {
      alias: body.alias,
      role: body.role,
      ...(resolved.kind === 'native' ? { parentKind: 'native' } : {}),
      ...(resolved.kind === 'managed' && resolved.parentSource ? { parentSource: resolved.parentSource } : {}),
    });
    if (!outcome.ok) {
      sendJson(res, outcome.status, outcome.body);
      return;
    }
    // Contract 1.45.0 (S8): display-only ownership snapshot for Pi children —
    // adoption never recovers, refuses, or modifies leases because of it.
    let ownership: Record<string, unknown> | undefined;
    try {
      const childEntry = await getNonCommandCodeRegistryEntry(childId);
      if (childEntry?.sdkType === 'pi' && childEntry.path) {
        const snapshot = readPiOwnershipStatus(childEntry.path);
        const leaseRecord = readPiLeaseRecord(childEntry.path);
        ownership = {
          status: snapshot.status,
          ...(snapshot.reason ? { reason: snapshot.reason } : {}),
          ...(snapshot.ownerPid !== undefined ? { ownerPid: snapshot.ownerPid } : {}),
          ...(snapshot.ownerMode !== undefined ? { ownerMode: snapshot.ownerMode } : {}),
          ...(snapshot.updatedAt !== undefined ? { updatedAt: new Date(snapshot.updatedAt).toISOString() } : {}),
          ...(leaseRecord?.state ? { leaseState: leaseRecord.state } : {}),
        };
      }
    } catch { /* non-fatal */ }
    const response: AdoptSessionResponse = {
      success: true,
      ...outcome.result,
      // Contract 1.63.0: the linkage source is carried in outcome.result —
      //  "declared" for a native-marked parent, "header" for a header-sourced
      //  managed adoption; absent otherwise (managed adoption as on 1.40.0).
      ...(body.alias ? { alias: body.alias } : {}),
      ...(body.role ? { role: body.role } : {}),
      ...(ownership ? { ownership } : {}),
    };
    sendJson(res, 200, response);
  }

  /** POST /api/v1/sessions/adopt-native — resolve an unmanaged native CLI
   *  session artefact on disk and register it as a linked child. */
  async function handleAdoptNativeSession(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    let raw: unknown = {};
    try {
      raw = (await readJsonBody<unknown>(req)) ?? {};
    } catch (err) {
      if (err instanceof RequestBodyTooLargeError) throw err;
      raw = {};
    }
    const parsed = adoptNativeBodySchema.safeParse(raw);
    if (!parsed.success) {
      sendJson(res, 400, {
        error: parsed.error.issues[0]?.message ?? 'Invalid request body',
        code: ErrorCode.INVALID_REQUEST,
        details: parsed.error.issues,
      });
      return;
    }
    const body = parsed.data;

    // Contract 1.54.0 (C5): explicit parent (header, then body) first; when the
    // caller named no parent at all, fall back to peer-credential caller
    // resolution. An explicit value that fails to resolve still 404s below.
    const explicitHeaderValue = req.headers['x-parent-session'] as string | undefined;
    let parentId = pickExplicitParentId(explicitHeaderValue, body.parentSessionId);
    let parentSource: 'header' | 'body' | 'peer' | undefined;
    if (parentId) {
      parentSource = explicitHeaderValue?.trim() ? 'header' : 'body';
    } else {
      try {
        const peer = await peerParentResolver.resolve(req);
        if (peer) {
          parentId = peer.sessionId;
          parentSource = 'peer';
        }
      } catch { /* linkage is best-effort */ }
    }
    if (parentId) {
      const parent = await resolveRegistrySession(parentId);
      if (!parent) {
        sendJson(res, 404, enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, `Parent session not found: ${parentId}`));
        return;
      }
    }

    const nativeIdField = body.runtime === 'claude' ? 'claudeSessionId'
      : body.runtime === 'commandcode' ? 'commandCodeNativeSessionId'
      : body.runtime === 'opencode' ? 'opencodeSessionId'
      : 'antigravityConversationId';

    // Already known in the registry → adopt the existing entry (no duplicate).
    const known = (await sessionRegistry.listAll()).find((entry) => entry[nativeIdField] === body.nativeId);
    if (known) {
      // Contract 1.65.0 (command-centre step 1k): the class is recorded once at
      // creation. An already-known entry's class was recorded at ITS creation;
      // an adopt-native that carries sessionClass for it is a 400, not a
      // silent ignore (the caller believes it recorded something).
      if (body.sessionClass) {
        sendJson(res, 400, enrichedErrorBody(
          ErrorCode.INVALID_REQUEST,
          'sessionClass cannot be set on an existing session: it is recorded once at creation and never changeable afterwards',
        ));
        return;
      }
      if (parentId) {
        const outcome = await adoptRegisteredSession(known.id, parentId, { alias: body.alias, role: body.role });
        if (!outcome.ok) {
          sendJson(res, outcome.status, outcome.body);
          return;
        }
      }
      const response: AdoptNativeSessionResponse = {
        success: true,
        sessionId: known.id,
        runtime: body.runtime,
        ...(parentId ? { parentSessionId: parentId, ...(parentSource ? { parentSource } : {}) } : {}),
        adopted: 'existing',
        nativePath: known.path,
        ...(body.alias ? { alias: body.alias } : {}),
        ...(body.role ? { role: body.role } : {}),
      };
      sendJson(res, 200, response);
      return;
    }

    const resolved = await resolveNativeSessionArtifact({
      runtime: body.runtime,
      nativeId: body.nativeId,
      cwd: body.cwd,
      roots: nativeRoots,
    });
    if (!resolved) {
      sendJson(res, 404, enrichedErrorBody(ErrorCode.NATIVE_SESSION_NOT_FOUND, `No native ${body.runtime} session '${body.nativeId}' found on disk`));
      return;
    }

    const mtimeIso = new Date(resolved.mtimeMs).toISOString();
    // Contract 1.65.0 (command-centre step 1k): this adoption CREATES the
    // registry entry, so the class is resolved here (declared or server-
    // derived validation marker) exactly like the create paths.
    const adoptSessionClass = resolveCreateSessionClass(body.sessionClass);
    const created = await sessionRegistry.upsert({
      sdkType: body.runtime,
      path: resolved.nativePath,
      [nativeIdField]: body.nativeId,
      cwd: body.cwd ?? resolved.fileCwd ?? '',
      firstMessage: resolved.preview ?? '',
      messageCount: resolved.messageCount ?? 0,
      createdAt: mtimeIso,
      lastActivity: mtimeIso,
      status: 'idle',
      origin: 'native-discovered',
      ...(parentId ? { parentSessionId: parentId } : {}),
      ...(adoptSessionClass ? { sessionClass: adoptSessionClass } : {}),
    } as Parameters<typeof sessionRegistry.upsert>[0]);

    if (parentId) {
      await adoptRegisteredSession(created.id, parentId, { alias: body.alias, role: body.role });
    }

    const response: AdoptNativeSessionResponse = {
      success: true,
      sessionId: created.id,
      runtime: body.runtime,
      ...(parentId ? { parentSessionId: parentId, ...(parentSource ? { parentSource } : {}) } : {}),
      adopted: 'created',
      nativePath: resolved.nativePath,
      ...(created.cwd ? { cwd: created.cwd } : {}),
      ...(body.alias ? { alias: body.alias } : {}),
      ...(body.role ? { role: body.role } : {}),
      ...(adoptSessionClass ? { sessionClass: adoptSessionClass } : {}),
    };
    sendJson(res, 200, response);
  }

  // ── Contract 1.65.0 (command-centre step 1k): archive / unarchive ──────────

  /** Resolve a session to the prefs identity the list uses for `archived`
   *  (`entry.path || entry.id`, or the Command Code service record's session
   *  id), plus the registry entry when one exists (for the liveness guard). */
  async function resolveArchiveTarget(sessionId: string): Promise<
    { identity: string; entry?: RegistryEntry; commandCodeRunning?: boolean } | undefined
  > {
    const entry = await getNonCommandCodeRegistryEntry(sessionId);
    if (entry) return { identity: entry.path || entry.id, entry };
    const record = await commandCodeService?.getSession(sessionId);
    if (record) {
      return {
        identity: record.sessionId,
        commandCodeRunning: Boolean(commandCodeService?.isRunning(sessionId)),
      };
    }
    return undefined;
  }

  /** Parse the optional archive/unarchive body ({ updatedAt?: epoch-ms }).
   *  An absent or empty body is fine; a malformed one is a 400. */
  async function parseArchiveBody(req: IncomingMessage): Promise<{ updatedAt?: number } | null> {
    let raw: unknown = {};
    try {
      raw = (await readJsonBody<unknown>(req)) ?? {};
    } catch (err) {
      if (err instanceof RequestBodyTooLargeError) throw err;
      raw = {};
    }
    const parsed = sessionArchiveBodySchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }

  /** POST /api/v1/sessions/:id/archive — stamp `archived` + `archivedAt` in
   *  the shared web-UI preferences (the same prefs-lock + LWW store the
   *  browser route writes), so the existing list `archived` flag reflects it.
   *  Guards: a pinned session (prefs pin or a live API pin/retention lease)
   *  refuses with 409 SESSION_PINNED — a pin is a deliberate protection an
   *  archive must never silently consume — and a session with a live turn
   *  refuses with 409 SESSION_BUSY. Idempotent: re-archiving keeps the
   *  original archivedAt stamp (the retention dwell clock never resets). */
  async function handleArchiveSession(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
  ): Promise<void> {
    try {
      const body = await parseArchiveBody(req);
      if (body === null) {
        sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'archive body must be an empty object or { updatedAt: <epoch-ms> }'));
        return;
      }
      const target = await resolveArchiveTarget(sessionId);
      if (!target) {
        sendJson(res, 404, enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, 'Session not found'));
        return;
      }
      // Pinned guard: the browser-visible prefs pin first, then any live
      // Internal API pin/retention lease (both surfaces report `pinned`).
      const resolver = await buildRegistryResolver(sessionRegistry);
      const key = toV2Key(target.identity, resolver).key;
      let prefsPinned = false;
      try {
        const prefs = await readPreferences(preferencesPath);
        prefsPinned = prefs.sessions[key]?.pinned === true;
      } catch { /* unreadable prefs = nothing pinned */ }
      if (prefsPinned || retentionProtection(sessionId).protected) {
        sendJson(res, 409, enrichedErrorBody(
          ErrorCode.SESSION_PINNED,
          'Session is pinned and refuses archive (unpin first if the archive is intended)',
        ));
        return;
      }
      // Live-turn guard: same liveness predicate the list uses.
      const live = target.entry
        ? evidenceStatus(target.entry) === 'running'
        : Boolean(target.commandCodeRunning);
      if (live) {
        sendJson(res, 409, enrichedErrorBody(
          ErrorCode.SESSION_BUSY,
          'Session has a live turn and refuses archive; retry once the turn ends',
        ));
        return;
      }
      // Key-based write: the key is resolved exactly as the list resolves its
      // `archived` flag (same registry, same toV2Key), so route and list can
      // never disagree — the path-based helper re-resolves through the
      // process-wide registry singleton instead of this route's registry.
      const prefs = await addArchivedKey(key, preferencesPath, body.updatedAt);
      sendJson(res, 200, {
        ok: true,
        sessionId,
        archived: true,
        archivedAt: prefs.sessions[key]?.archivedAt,
      });
    } catch (err) {
      logger.errorObject('Failed to archive session', err);
      sendJson(res, 500, { error: 'Failed to archive session', code: ErrorCode.INTERNAL_ERROR });
    }
  }

  /** POST /api/v1/sessions/:id/unarchive — clear `archived` + `archivedAt`.
   *  LWW-aware through the shared helper: a stale `updatedAt` is rejected and
   *  changes nothing. Idempotent. No pin/liveness guard: unarchiving only
   *  restores visibility and never consumes a protection. */
  async function handleUnarchiveSession(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
  ): Promise<void> {
    try {
      const body = await parseArchiveBody(req);
      if (body === null) {
        sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'unarchive body must be an empty object or { updatedAt: <epoch-ms> }'));
        return;
      }
      const target = await resolveArchiveTarget(sessionId);
      if (!target) {
        sendJson(res, 404, enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, 'Session not found'));
        return;
      }
      // Key-based clear, same key rule as the archive write (see above).
      const resolver = await buildRegistryResolver(sessionRegistry);
      const key = toV2Key(target.identity, resolver).key;
      await removeArchivedKey(key, preferencesPath, body.updatedAt);
      sendJson(res, 200, { ok: true, sessionId, archived: false });
    } catch (err) {
      logger.errorObject('Failed to unarchive session', err);
      sendJson(res, 500, { error: 'Failed to unarchive session', code: ErrorCode.INTERNAL_ERROR });
    }
  }

  async function handleSessionControl(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
  ): Promise<void> {
    const raw = await readJsonBody<unknown>(req);
    const parsed = sessionControlBodySchema.safeParse(raw);
    if (!parsed.success) {
      sendJson(res, 400, {
        error: parsed.error.issues[0]?.message ?? 'Invalid request body',
        code: ErrorCode.INVALID_REQUEST,
        details: parsed.error.issues,
      });
      return;
    }
    const body = parsed.data as SessionControlRequest;

    // Contract 1.40.0: adoption is runtime-agnostic registry linkage — handle it
    // before the per-runtime control branches (works for Command Code too).
    if (body.action === 'adopt') {
      // Correction round 1: create-path precedence — the native marker is
      // body-scoped and a resolvable header wins as a managed adoption.
      const resolved = await resolveAdoptParent(req, body);
      if (resolved.kind === 'error') {
        // The control lane's own wording for a missing parent identity.
        if (resolved.status === 400) {
          sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'parentSessionId (body) or X-Parent-Session (header) is required for adopt'));
        } else {
          sendJson(res, resolved.status, resolved.body);
        }
        return;
      }
      const outcome = await adoptRegisteredSession(sessionId, resolved.parentId, {
        alias: body.alias,
        role: body.role,
        ...(resolved.kind === 'native' ? { parentKind: 'native' } : {}),
        ...(resolved.kind === 'managed' && resolved.parentSource ? { parentSource: resolved.parentSource } : {}),
      });
      if (!outcome.ok) {
        sendJson(res, outcome.status, outcome.body);
        return;
      }
      const response: SessionControlResponse = {
        success: true,
        action: 'adopt',
        childSessionId: outcome.result.childSessionId,
        parentSessionId: outcome.result.parentSessionId,
        runtime: outcome.result.runtime,
        // Contract 1.63.0 (correction round 1): echo the linkage source
        //  ("declared" / "header"), matching the /:id/adopt response.
        ...(outcome.result.parentSource ? { parentSource: outcome.result.parentSource } : {}),
        ...(body.alias ? { alias: body.alias } : {}),
        ...(body.role ? { role: body.role } : {}),
      };
      sendJson(res, 200, response);
      return;
    }

    const commandCodeEntry = await commandCodeService?.findSession(sessionId);
    if (commandCodeEntry) {
      if (body.action === 'set_model') {
        if (body.modelId !== commandCodeEntry.modelSelector) {
          sendJson(res, 400, enrichedErrorBody(ErrorCode.COMMANDCODE_MODEL_UNAVAILABLE, 'Command Code model selection is fixed to the session route'));
          return;
        }
        sendJson(res, 200, { success: true, action: 'set_model', modelId: body.modelId } satisfies SessionControlResponse);
        return;
      }
      if (body.action === 'set_effort') {
        try {
          const updated = await commandCodeService!.setEffort(commandCodeEntry.sessionId, body.effort);
          sendJson(res, 200, {
            success: true,
            action: 'set_effort',
            effort: updated.effort,
            defaultEffort: updated.defaultEffort,
          } satisfies SessionControlResponse);
        } catch (error) {
          const runtimeError = error as CommandCodeRuntimeError;
          if (runtimeError instanceof CommandCodeRuntimeError && runtimeError.code === 'effort_unsupported') {
            sendJson(res, 400, enrichedErrorBody(ErrorCode.COMMANDCODE_EFFORT_UNSUPPORTED, runtimeError.message));
          } else if (runtimeError instanceof CommandCodeRuntimeError && /already running|idle/i.test(runtimeError.message)) {
            sendJson(res, 409, enrichedErrorBody(ErrorCode.SESSION_BUSY, runtimeError.message));
          } else {
            sendJson(res, 500, { error: error instanceof Error ? error.message : 'Failed to set Command Code effort', code: ErrorCode.INTERNAL_ERROR });
          }
        }
        return;
      }
      if (body.action === 'acquire_retention') {
        if (!pinExpiry || !body.retention) {
          sendJson(res, 400, { error: 'retention is required', code: ErrorCode.INVALID_REQUEST });
          return;
        }
        let result: ApplyPinResult;
        try {
          result = await pinExpiry.acquireLease(commandCodeEntry.sessionId, {
            mode: body.retention.mode,
            ttlSeconds: body.retention.ttlSeconds,
            ownerId: body.retention.ownerId,
            label: body.retention.label,
            sessionPath: commandCodeEntry.sessionId,
            runtime: 'commandcode',
          });
        } catch (error) {
          sendJson(res, 503, { error: error instanceof Error ? error.message : 'Retention store unavailable', code: ErrorCode.RETENTION_STORE_UNAVAILABLE });
          return;
        }
        if (!result.retentionLeaseId) {
          sendJson(res, 409, { error: 'Required resident retention capacity is unavailable', code: ErrorCode.RETENTION_RESIDENT_CAPACITY_EXHAUSTED });
          return;
        }
        sendJson(res, 200, {
          success: true,
          action: 'acquire_retention',
          pinned: commandCodeService!.isSessionPinned(commandCodeEntry.sessionId),
          retention: {
            leaseId: result.retentionLeaseId,
            mode: body.retention.mode,
            ownerId: body.retention.ownerId,
            expiresAt: new Date(result.pinnedUntil as number).toISOString(),
          },
        } satisfies SessionControlResponse);
        return;
      }
      if (body.action === 'renew_retention') {
        if (!pinExpiry || !body.retentionLeaseId) {
          sendJson(res, 400, { error: 'retentionLeaseId is required', code: ErrorCode.INVALID_REQUEST });
          return;
        }
        const claim = pinExpiry.listLeases(commandCodeEntry.sessionId).find((item) => item.leaseId === body.retentionLeaseId);
        if (!claim) {
          sendJson(res, 404, { error: 'Retention lease not found', code: ErrorCode.RETENTION_CLAIM_NOT_FOUND });
          return;
        }
        if (body.ownerId !== undefined && claim.ownerId !== body.ownerId) {
          sendJson(res, 409, { error: 'Retention lease owner mismatch', code: ErrorCode.RETENTION_CLAIM_OWNER_MISMATCH });
          return;
        }
        let result: ApplyPinResult;
        try {
          result = await pinExpiry.renewLease(commandCodeEntry.sessionId, body.retentionLeaseId, body.pinTtlSeconds);
        } catch (error) {
          sendJson(res, 503, { error: error instanceof Error ? error.message : 'Retention store unavailable', code: ErrorCode.RETENTION_STORE_UNAVAILABLE });
          return;
        }
        sendJson(res, 200, {
          success: true,
          action: 'renew_retention',
          pinned: commandCodeService!.isSessionPinned(commandCodeEntry.sessionId),
          retention: {
            leaseId: body.retentionLeaseId,
            mode: result.retentionMode!,
            ownerId: claim.ownerId ?? '',
            expiresAt: new Date(result.pinnedUntil as number).toISOString(),
          },
        } satisfies SessionControlResponse);
        return;
      }
      if (body.action === 'release_retention') {
        if (!pinExpiry || !body.retentionLeaseId) {
          sendJson(res, 400, { error: 'retentionLeaseId is required', code: ErrorCode.INVALID_REQUEST });
          return;
        }
        try {
          await pinExpiry.releaseLease(commandCodeEntry.sessionId, body.retentionLeaseId, body.ownerId);
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          const code = message === 'RETENTION_CLAIM_OWNER_MISMATCH'
            ? ErrorCode.RETENTION_CLAIM_OWNER_MISMATCH
            : message === 'RETENTION_CLAIM_NOT_FOUND'
              ? ErrorCode.RETENTION_CLAIM_NOT_FOUND
              : ErrorCode.RETENTION_STORE_UNAVAILABLE;
          const status = code === ErrorCode.RETENTION_CLAIM_OWNER_MISMATCH ? 409
            : code === ErrorCode.RETENTION_CLAIM_NOT_FOUND ? 404 : 503;
          sendJson(res, status, { error: message || code, code });
          return;
        }
        sendJson(res, 200, { success: true, action: 'release_retention', pinned: commandCodeService!.isSessionPinned(commandCodeEntry.sessionId) } satisfies SessionControlResponse);
        return;
      }
      if (body.action === 'pin') {
        if (pinExpiry) {
          const result = await pinExpiry.applyPin(commandCodeEntry.sessionId, {
            ttlSeconds: body.pinTtlSeconds,
            sessionPath: commandCodeEntry.sessionId,
            runtime: 'commandcode',
            label: 'internal-api:control',
          });
          sendJson(res, 200, { success: result.pinned, action: 'pin', ...pinResponseFields(result) } satisfies SessionControlResponse);
        } else {
          const pinned = commandCodeService!.pinSession(commandCodeEntry.sessionId);
          sendJson(res, 200, { success: pinned, action: 'pin', pinned } satisfies SessionControlResponse);
        }
        return;
      }
      if (body.action === 'unpin') {
        if (pinExpiry) {
          await pinExpiry.releaseLegacyLease(commandCodeEntry.sessionId);
        } else {
          commandCodeService!.unpinSession(commandCodeEntry.sessionId, 'internal-api:legacy-untracked');
        }
        sendJson(res, 200, {
          success: true,
          action: 'unpin',
          pinned: commandCodeService!.isSessionPinned(commandCodeEntry.sessionId),
        } satisfies SessionControlResponse);
        return;
      }
      sendJson(res, 400, enrichedErrorBody(ErrorCode.UNSUPPORTED_OPERATION, 'This session control operation is not supported for Command Code'));
      return;
    }

    const entry = await getNonCommandCodeRegistryEntry(sessionId);
    if (!entry) {
      sendJson(res, 404, enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, 'Session not found'));
      return;
    }

    // Contract 1.45.0 Phase 4b: ownership gate before control actions reach
    // the runtime (set_model / set_thinking_level / pin family).
    if (entry.sdkType === 'pi') {
      const gate = await resolvePiOwnershipGate(entry);
      if (!gate.ok) {
        sendJson(res, 409, gate.response);
        return;
      }
    }

    try {
      let response: SessionControlResponse;
      switch (body.action) {
        case 'set_model': {
          if (!body.modelId) {
            sendJson(res, 400, { error: 'modelId is required for set_model', code: ErrorCode.INVALID_REQUEST });
            return;
          }
          if (entry.sdkType === 'opencode' && !opencodeService.isEnabled()) {
            sendJson(res, 503, enrichedErrorBody(ErrorCode.OPENCODE_UNAVAILABLE, 'OpenCode runtime is disabled (OPENCODE_ENABLED=false)'));
            return;
          }

          if (entry.sdkType === 'claude') {
            let normalizedModel: string;
            try {
              normalizedModel = await claudeService.setModel(sessionId, body.modelId);
            } catch (error) {
              if (!(error instanceof ClaudeModelNotRecognisedError)) throw error;
              sendJson(res, 400, enrichedErrorBody(error.code, error.message));
              return;
            }
            response = { success: true, action: 'set_model', modelId: normalizedModel };
          } else if (entry.sdkType === 'opencode') {
            const normalizedModel = await opencodeService.setModel(sessionId, body.modelId);
            response = { success: true, action: 'set_model', modelId: normalizedModel };
          } else if (entry.sdkType === 'antigravity') {
            // O3: model changes apply between turns — refuse on a busy session.
            if (isSessionBusy(entry)) {
              res.setHeader('Retry-After', String(admission.snapshot().retryAfterSeconds));
              sendJson(res, 409, enrichedErrorBody(ErrorCode.SESSION_BUSY, 'Session is currently busy; model changes apply between turns'));
              return;
            }
            const normalizedModel = await antigravityService.setModel(sessionId, body.modelId);
            response = { success: true, action: 'set_model', modelId: normalizedModel };
          } else if (entry.sdkType === 'devin') {
            // Ruling 01: every catalogue model; busy refuses like antigravity.
            if (!devinService) {
              sendJson(res, 503, enrichedErrorBody(ErrorCode.RUNTIME_UNAVAILABLE, 'Devin runtime is not configured'));
              return;
            }
            try {
              const normalizedModel = await devinService.setModel(sessionId, body.modelId);
              response = { success: true, action: 'set_model', modelId: normalizedModel };
            } catch (error) {
              const message = error instanceof Error ? error.message : 'Failed to change model';
              if (message.includes('SESSION_BUSY')) {
                res.setHeader('Retry-After', String(admission.snapshot().retryAfterSeconds));
                sendJson(res, 409, enrichedErrorBody(ErrorCode.SESSION_BUSY, message));
                return;
              }
              sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, message));
              return;
            }
          } else {
            try {
              assertPiModelAllowed(body.modelId, blockedPiProviders);
            } catch (error) {
              if (error instanceof PiProviderNotAllowedError) {
                sendExecutionPolicyError(res, error);
                return;
              }
              throw error;
            }
            await piService.setModel(sessionId, body.modelId);
            // Contract 1.33.0: persist the rebind so it survives rehydration
            // (the old in-memory-only rebind was lost on eviction).
            await sessionRegistry.patchSessionMeta(sessionId, { model: body.modelId });
            response = { success: true, action: 'set_model', modelId: body.modelId };
          }
          break;
        }

        case 'set_thinking_level': {
          if (!body.level) {
            sendJson(res, 400, { error: 'level is required for set_thinking_level', code: ErrorCode.INVALID_REQUEST });
            return;
          }
          if (!isThinkingLevel(body.level)) {
            sendJson(res, 400, { error: 'level is invalid for set_thinking_level', code: ErrorCode.INVALID_REQUEST });
            return;
          }
          if (entry.sdkType === 'opencode' && !opencodeService.isEnabled()) {
            sendJson(res, 503, enrichedErrorBody(ErrorCode.OPENCODE_UNAVAILABLE, 'OpenCode runtime is disabled (OPENCODE_ENABLED=false)'));
            return;
          }

          let effectiveThinkingLevel = body.level;
          if (entry.sdkType === 'claude') {
            claudeService.setThinkingLevel(sessionId, body.level);
          } else if (entry.sdkType === 'opencode') {
            await opencodeService.setThinkingLevel(sessionId, body.level);
          } else if (entry.sdkType === 'antigravity') {
            // Stream-json mode: thinking level = sibling slug swap (no --effort
            // flag — live-validated conflict semantics). The resolved slug is
            // the honest read-back: it is what init.model will echo.
            if (typeof antigravityService.setThinkingLevel !== 'function') {
              sendJson(res, 400, enrichedErrorBody(ErrorCode.UNSUPPORTED_OPERATION, 'Thinking level not supported for this runtime'));
              return;
            }
            try {
              const resolvedSlug = await antigravityService.setThinkingLevel(sessionId, body.level);
              sendJson(res, 200, { success: true, action: 'set_thinking_level', level: body.level, model: resolvedSlug });
            } catch (error) {
              sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, error instanceof Error ? error.message : 'Thinking level not resolvable for this model'));
            }
            return;
          } else if (entry.sdkType === 'devin') {
            // Plan D4: sibling-model swap among low|medium|high|xhigh|max;
            // busy refuses with 409 SESSION_BUSY.
            if (!devinService) {
              sendJson(res, 503, enrichedErrorBody(ErrorCode.RUNTIME_UNAVAILABLE, 'Devin runtime is not configured'));
              return;
            }
            try {
              const resolvedSlug = await devinService.setThinkingLevel(sessionId, body.level);
              sendJson(res, 200, { success: true, action: 'set_thinking_level', level: body.level, model: resolvedSlug });
            } catch (error) {
              const message = error instanceof Error ? error.message : 'Thinking level not resolvable for this model';
              if (message.includes('SESSION_BUSY')) {
                res.setHeader('Retry-After', String(admission.snapshot().retryAfterSeconds));
                sendJson(res, 409, enrichedErrorBody(ErrorCode.SESSION_BUSY, message));
                return;
              }
              sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, message));
            }
            return;
          } else if (entry.sdkType === 'pi') {
            // Captured outside the deferred callback: TS narrowing on
            // body.level (guaranteed non-null by the case guard above) does
            // not survive into closures.
            const requestedLevel = body.level as NonNullable<typeof body.level>;
            // Contract 1.45.0 Phase 3 (S5): an unloaded registered session is
            // lazy-loaded (dispatch-path pattern) instead of 404ing while
            // GET /sessions/:id reports it healthy. A genuinely unloadable
            // session still fails loudly below.
            effectiveThinkingLevel = await withLazyLoadedPiAgentSession(entry, (agentSession) => {
              agentSession.setThinkingLevel(requestedLevel);
              // Pi clamps unsupported requests to the nearest model-supported
              // level. Return the read-back value so callers can fail closed
              // instead of treating an echoed request as proof of effect.
              return agentSession.thinkingLevel;
            });
            // Contract 1.33.0: persist the clamped read-back so dispatch-time
            // rehydration restores the level actually in force.
            await sessionRegistry.patchSessionMeta(sessionId, { thinkingLevel: effectiveThinkingLevel });
          } else {
            sendJson(res, 400, enrichedErrorBody(ErrorCode.UNSUPPORTED_OPERATION, 'Thinking level not supported for this runtime'));
            return;
          }

          response = { success: true, action: 'set_thinking_level', level: effectiveThinkingLevel };
          break;
        }

        case 'pin': {
          if (pinExpiry) {
            const result = await pinExpiry.applyPin(sessionId, {
              ttlSeconds: body.pinTtlSeconds,
              sessionPath: entry.path,
              runtime: entry.sdkType as SessionRuntime,
              label: 'internal-api:control',
            });
            response = { success: result.pinned, action: 'pin', ...pinResponseFields(result) };
          } else {
            let pinned: boolean;
            if (entry.sdkType === 'claude') {
              pinned = claudeService.pinSession(sessionId);
            } else if (entry.sdkType === 'opencode') {
              pinned = await opencodeService.pinSession(sessionId);
            } else if (entry.sdkType === 'antigravity') {
              pinned = await antigravityService.pinSession(sessionId);
            } else {
              pinned = multiSessionManager.pinSession(entry.path);
            }
            response = { success: pinned, action: 'pin', pinned };
          }
          break;
        }

        case 'acquire_retention': {
          if (!pinExpiry || !body.retention) {
            sendJson(res, 400, { error: 'retention is required', code: ErrorCode.INVALID_REQUEST });
            return;
          }
          let result: ApplyPinResult;
          try {
            result = await pinExpiry.acquireLease(sessionId, {
              mode: body.retention.mode,
              ttlSeconds: body.retention.ttlSeconds,
              ownerId: body.retention.ownerId,
              label: body.retention.label,
              sessionPath: entry.path,
              runtime: entry.sdkType as SessionRuntime,
            });
          } catch (error) {
            sendJson(res, 503, { error: error instanceof Error ? error.message : 'Retention store unavailable', code: ErrorCode.RETENTION_STORE_UNAVAILABLE });
            return;
          }
          if (!result.retentionLeaseId) {
            sendJson(res, 409, { error: 'Required resident retention capacity is unavailable', code: ErrorCode.RETENTION_RESIDENT_CAPACITY_EXHAUSTED });
            return;
          }
          response = {
            success: true,
            action: 'acquire_retention',
            pinned: isSessionPinnedByEntry(entry),
            retention: {
              leaseId: result.retentionLeaseId,
              mode: body.retention.mode,
              ownerId: body.retention.ownerId,
              expiresAt: new Date(result.pinnedUntil as number).toISOString(),
            },
          };
          break;
        }

        case 'renew_retention': {
          if (!pinExpiry || !body.retentionLeaseId) {
            sendJson(res, 400, { error: 'retentionLeaseId is required', code: ErrorCode.INVALID_REQUEST });
            return;
          }
          const claim = pinExpiry.listLeases(sessionId).find((item) => item.leaseId === body.retentionLeaseId);
          if (!claim) {
            sendJson(res, 404, { error: 'Retention lease not found', code: ErrorCode.RETENTION_CLAIM_NOT_FOUND });
            return;
          }
          if (body.ownerId !== undefined && claim.ownerId !== body.ownerId) {
            sendJson(res, 409, { error: 'Retention lease owner mismatch', code: ErrorCode.RETENTION_CLAIM_OWNER_MISMATCH });
            return;
          }
          let result: ApplyPinResult;
          try {
            result = await pinExpiry.renewLease(sessionId, body.retentionLeaseId, body.pinTtlSeconds);
          } catch (error) {
            sendJson(res, 503, { error: error instanceof Error ? error.message : 'Retention store unavailable', code: ErrorCode.RETENTION_STORE_UNAVAILABLE });
            return;
          }
          response = {
            success: true,
            action: 'renew_retention',
            pinned: isSessionPinnedByEntry(entry),
            retention: {
              leaseId: body.retentionLeaseId,
              mode: result.retentionMode!,
              ownerId: claim.ownerId ?? '',
              expiresAt: new Date(result.pinnedUntil as number).toISOString(),
            },
          };
          break;
        }

        case 'release_retention': {
          if (!pinExpiry || !body.retentionLeaseId) {
            sendJson(res, 400, { error: 'retentionLeaseId is required', code: ErrorCode.INVALID_REQUEST });
            return;
          }
          try {
            await pinExpiry.releaseLease(sessionId, body.retentionLeaseId, body.ownerId);
          } catch (error) {
            const message = error instanceof Error ? error.message : '';
            const code = message === 'RETENTION_CLAIM_OWNER_MISMATCH'
              ? ErrorCode.RETENTION_CLAIM_OWNER_MISMATCH
              : message === 'RETENTION_CLAIM_NOT_FOUND'
                ? ErrorCode.RETENTION_CLAIM_NOT_FOUND
                : ErrorCode.RETENTION_STORE_UNAVAILABLE;
            const status = code === ErrorCode.RETENTION_CLAIM_OWNER_MISMATCH ? 409
              : code === ErrorCode.RETENTION_CLAIM_NOT_FOUND ? 404 : 503;
            sendJson(res, status, { error: message || code, code });
            return;
          }
          response = { success: true, action: 'release_retention', pinned: isSessionPinnedByEntry(entry) };
          break;
        }

        case 'unpin': {
          // Legacy Internal API unpin releases only Internal API leases. It must
          // never clear a human Web UI or watch-owned runtime claim.
          if (pinExpiry) {
            await pinExpiry.releaseLegacyLease(sessionId);
          } else {
            await unpinSessionById(sessionId, 'internal-api:legacy-untracked');
          }
          response = { success: true, action: 'unpin', pinned: isSessionPinnedByEntry(entry) };
          break;
        }

        default:
          sendJson(res, 400, { error: `Unsupported action '${(body as { action?: string }).action}'`, code: ErrorCode.INVALID_REQUEST });
          return;
      }

      sendJson(res, 200, response);
    } catch (err) {
      logger.errorObject('Session control failed', err);
      sendJson(res, 500, { error: err instanceof Error ? err.message : 'Session control failed', code: ErrorCode.INTERNAL_ERROR });
    }
  }

  function validateStringRecord(value: unknown, fieldName: string): string | null {
    if (value === undefined) return null;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return `${fieldName} must be an object`;
    }
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (typeof key !== 'string' || key.length === 0 || typeof item !== 'string') {
        return `${fieldName} must be an object whose values are strings`;
      }
    }
    return null;
  }

  function validateAskUserQuestionAnnotations(value: unknown): string | null {
    if (value === undefined) return null;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return 'annotations must be an object';
    }
    for (const item of Object.values(value as Record<string, unknown>)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return 'annotations values must be objects';
      }
      const annotation = item as Record<string, unknown>;
      if (annotation.preview !== undefined && typeof annotation.preview !== 'string') {
        return 'annotations preview values must be strings';
      }
      if (annotation.notes !== undefined && typeof annotation.notes !== 'string') {
        return 'annotations notes values must be strings';
      }
    }
    return null;
  }

  // ─── Goal function (contract 1.27.0) ────────────────────────────────────────

  /**
   * Internal capture response used to reuse the full prompt pipeline from the
   * goal control route: the pipeline writes a complete JSON API response into
   * this object, which the caller then interprets and (on success) augments
   * with a fresh goal projection.
   */
  function createCaptureResponse(): ServerResponse & { statusCode: number; body: string; headers: Record<string, string>; ended: Promise<void> } {
    const chunks: Buffer[] = [];
    const res = new Writable({
      write(chunk: Buffer, _enc: unknown, cb: (e?: Error | null) => void) { chunks.push(chunk); cb(); },
    }) as unknown as ServerResponse & { statusCode: number; body: string; headers: Record<string, string>; ended: Promise<void> };
    let ended = false;
    // C1 (contract 1.58.2): capture setHeader values (Retry-After travels in
    // refusals) and expose the response's end as a promise, so an internal
    // caller can distinguish "pipeline refused" from "dispatch accepted".
    let signalEnded: () => void = () => undefined;
    const endedPromise = new Promise<void>((resolve) => { signalEnded = resolve; });
    res.headers = {};
    res.ended = endedPromise;
    res.statusCode = 200;
    res.setHeader = ((_name: string, _value: unknown) => { res.headers[String(_name).toLowerCase()] = String(_value); return res; }) as never;
    res.writeHead = ((_code: number) => { res.statusCode = _code; return res; }) as never;
    res.end = ((_data?: string | Buffer) => {
      if (_data !== undefined) chunks.push(Buffer.isBuffer(_data) ? _data : Buffer.from(_data));
      if (!ended) { ended = true; res.body = Buffer.concat(chunks).toString(); signalEnded(); }
      return res;
    }) as never;
    res.on = (() => res) as never;
    res.getHeader = () => undefined;
    return res;
  }

  /** Minimal JSON request carrying `{message, verbosity, detach}` for internal prompt-pipeline reuse. */
  function synthesizePromptRequest(message: string, options: { detach?: boolean; mode?: PromptMode } = {}): IncomingMessage {
    const req = new PassThrough() as unknown as IncomingMessage;
    (req as { method?: string }).method = 'POST';
    (req as { url?: string }).url = '/api/v1/sessions/goal-internal/prompt';
    (req as { headers?: Record<string, string> }).headers = { 'content-type': 'application/json' };
    process.nextTick(() => {
      (req as unknown as PassThrough).emit('data', Buffer.from(JSON.stringify({ message, verbosity: 'answers', ...(options.detach ? { detach: true } : {}), ...(options.mode ? { mode: options.mode } : {}) })));
      (req as unknown as PassThrough).emit('end');
    });
    return req;
  }

  /** Dispatch a message through the real prompt pipeline detached (fire-and-forget, receipted). */
  async function dispatchDetachedInternal(sessionId: string, message: string, options: { queueWhenBusy?: boolean } = {}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const innerRes = createCaptureResponse();
    await handleSendPrompt(synthesizePromptRequest(message, { detach: true, ...(options.queueWhenBusy ? { mode: 'follow_up' as const } : {}) }), innerRes, sessionId);
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(innerRes.body) as Record<string, unknown>; } catch { /* non-JSON */ }
    return { statusCode: innerRes.statusCode, body };
  }

  /** Honest unsupported projection for runtimes without a goal path yet/out of scope. */
  function unsupportedGoalProjection(): SessionGoalProjection {
    return { supported: false, status: 'unknown' };
  }

  async function readGoalProjection(entry: RegistryEntry): Promise<SessionGoalProjection> {
    // Contract 1.62.0 (W2-a): responses carry the same goalId the events do.
    // Keys match the broker keys (Pi: sessionPath; others: the registry id).
    if (entry.sdkType === 'pi') return getGoalIdStore().stamp(entry.path, await readProjectPiGoalState(entry.path));
    if (entry.sdkType === 'claude') return readClaudeGoalProjection(entry);
    if (entry.sdkType === 'antigravity') return getGoalIdStore().stamp(entry.id, projectAgyGoal(await agyGoalStore.get(entry.id)));
    // Contract 1.68.0: the devin goal is the antigravity server-owned manager
    // mirrored with Devin names; the registry id is the broker key.
    if (entry.sdkType === 'devin') return getGoalIdStore().stamp(entry.id, projectDevinGoal(await devinGoalStore.get(entry.id)));
    // Command Code gains its mod-state channel in Phase 3. OpenCode
    // is out of scope (plan D1).
    return unsupportedGoalProjection();
  }

  /** Per-session auto-continue/pause ledger (Claude). Lives under the claude session dir.
   *  Every patch invalidates that session's nudger sweep cache entry, keeping the
   *  cached projections consistent with the control records they were built from. */
  const claudeGoalSweepCache = new GoalSweepReadCache<SessionGoalProjection>();
  const claudeGoalStore = new ClaudeGoalControlStore(path.join(claudeSessionDir, 'goal-control'), (sessionId) => claudeGoalSweepCache.invalidate(sessionId));

  /** Auto-continue nudger (D3 wide). Started with the routes, stopped in shutdown(). */
  const claudeGoalNudger = createClaudeGoalNudger({
    config: loadClaudeGoalAutoContinueConfig(),
    listSupportedSessions: async () =>
      (await sessionRegistry.listAll())
        .filter((e) => e.sdkType === 'claude' && e.claudeProfileBackend !== 'channel' && e.claudeSessionId)
        .map((e) => ({ sessionId: e.id })),
    isRunning: (id) => claudeService.isRunning(id),
    readGoal: async (id) => {
      const entry = await getNonCommandCodeRegistryEntry(id);
      if (!entry || entry.sdkType !== 'claude') return null;
      // Sweep path uses the mtime-keyed cache: unchanged transcripts return the
      // cached projection instead of re-reading every transcript each tick.
      return readClaudeGoalProjectionCached(entry);
    },
    getStore: () => claudeGoalStore,
    dispatchDetached: async (id, message) => {
      await dispatchDetachedInternal(id, message);
    },
    publish: (id, event) => {
      try {
        broker.publish(id, { type: event.type, timestamp: event.timestamp, data: event.data } as NormalizedEvent);
        if (event.type === 'goal_state' && onBrowserMessage) {
          emitGoalBrowserBridge(id, event.data as SessionGoalProjection);
        }
      } catch { /* non-fatal */ }
    },
  });
  claudeGoalNudger.start();

  /** Contract 1.38.0 — Antigravity goal ledger (server-owned; agy has no native goal). */
  const agyGoalStore = new AntigravityGoalControlStore(path.join(antigravitySessionDir, 'goal-control'));
  const agyGoalSweeper = createAgyGoalSweeper({
    config: loadAgyGoalAutoContinueConfig(),
    listGoalSessions: () => agyGoalStore.listSessionIds(),
    isRunning: (id) => antigravityService.isRunning(id),
    getStore: () => agyGoalStore,
    readLastCompletedTurn: (id) => antigravityService.getLastCompletedTurn(id),
    sessionCwd: (id) => antigravityService.getSessionCwd(id),
    dispatch: async (id, message) => {
      const dispatched = await dispatchDetachedInternal(id, message);
      if (dispatched.statusCode !== 200 && dispatched.statusCode !== 202) {
        throw new Error(`goal continuation dispatch failed (${dispatched.statusCode})`);
      }
    },
    publish: (sessionId, event) => {
      try {
        broker.publish(sessionId, event as NormalizedEvent);
        emitGoalBrowserBridge(sessionId, event.data as SessionGoalProjection);
      } catch { /* non-fatal */ }
    },
  });
  agyGoalSweeper.start();

  /** Contract 1.68.0 — Devin goal ledger (server-owned; mirrors the antigravity goal with Devin names). */
  const devinGoalStore = new DevinGoalControlStore(path.join(devinSessionDir, 'goal-control'));
  const devinGoalSweeper = createDevinGoalSweeper({
    config: loadDevinGoalAutoContinueConfig(),
    listGoalSessions: () => devinGoalStore.listSessionIds(),
    isRunning: (id) => devinService?.isRunning(id) ?? false,
    getStore: () => devinGoalStore,
    readLastCompletedTurn: (id) => devinService?.getLastCompletedTurn(id) ?? Promise.resolve(null),
    sessionCwd: (id) => devinService?.getSessionCwd(id) ?? Promise.resolve(undefined),
    dispatch: async (id, message) => {
      // Contract 1.68.0: a devin continuation queues when busy (the service's
      // FIFO follow-up queue) instead of being refused and re-attempted.
      const dispatched = await dispatchDetachedInternal(id, message, { queueWhenBusy: true });
      if (dispatched.statusCode !== 200 && dispatched.statusCode !== 202) {
        throw new Error(`goal continuation dispatch failed (${dispatched.statusCode})`);
      }
    },
    publish: (sessionId, event) => {
      try {
        broker.publish(sessionId, event as NormalizedEvent);
        emitGoalBrowserBridge(sessionId, event.data as SessionGoalProjection);
      } catch { /* non-fatal */ }
    },
  });
  devinGoalSweeper.start();

  // Contract 1.62.0 (W2-b): a goal that reads `running` while its session has
  // been idle GOAL_STALL_MINUTES emits goal_state {stalled:true, stalledForMs}.
  goalStall.monitor = createGoalStallMonitor({
    config: loadGoalStallConfig(),
    resolve: async (key) => {
      // Broker keys: Pi = sessionPath; every other runtime = the registry id.
      const commandCodeEntry = await commandCodeService?.findSession(key);
      if (commandCodeEntry) {
        return {
          busy: Boolean(commandCodeService?.isRunning(key) || activeDirectDispatchTokens.has(key)),
          projection: await readCommandCodeGoalProjection(commandCodeEntry),
        };
      }
      const entry = (await sessionRegistry.getByPath(key)) ?? (await getNonCommandCodeRegistryEntry(key));
      if (!entry) return null;
      return { busy: isSessionBusy(entry), projection: await readGoalProjection(entry) };
    },
    publish: (key, event) => {
      try {
        broker.publish(key, event as NormalizedEvent);
      } catch { /* non-fatal */ }
    },
  });
  goalStall.monitor.start();

  /**
   * Bridge a canonical goal projection to the browser: synthesizes the
   * extension-UI-grammar messages the client goal surface already parses.
   */
  function emitGoalBrowserBridge(sessionId: string, projection: SessionGoalProjection): void {
    if (!onBrowserMessage) return;
    for (const message of buildGoalBrowserMessages(sessionId, projection)) {
      try {
        onBrowserMessage(message);
      } catch { /* non-fatal */ }
    }
  }

  /** Contract 1.38.0 — antigravity goal control (server-side manager; agy has no native /goal). */
  /** Does this dispatch refusal mean only "the session is still finishing a turn"?
   *
   *  The goal-control branches own the ledger; the continuation prompt is a
   *  best-effort kick. `handleSendPrompt` claims a per-session direct-dispatch
   *  token for a prompt-mode turn and, for a DETACHED dispatch, answers 202
   *  without releasing it — the token is released only when that turn's run
   *  receipt terminalises (and terminalising writes receipts). A control action
   *  that arrives in that window therefore sees the pipeline refuse with
   *  409 SESSION_BUSY while `antigravityService.isRunning()` reads idle: two busy
   *  definitions disagreeing. Forwarding that refusal fails the control action
   *  for a turn that is merely settling, which is what made a `resume` racing the
   *  previous detached turn fail with a raw 409 in CI (2026-09-15, goal-routes).
   *  `start` already tolerated the busy case; both branches now answer 200 with an
   *  honest note, and the sweeper continues from the next completed turn. Every
   *  other refusal is still forwarded unchanged. */
  /** Honest refusal-tolerating helper shared by every server-owned goal manager:
   *  does this dispatch refusal mean only "the session is still finishing a turn"?
   *  (The long antigravity rationale comment sits with the agy handler.) */
  function goalDispatchRefusedAsBusy(dispatched: { statusCode: number; body: Record<string, unknown> }): boolean {
    return dispatched.statusCode === 409 && dispatched.body?.code === ErrorCode.SESSION_BUSY;
  }

  async function handleSessionGoalControlAntigravity(
    res: ServerResponse,
    sessionId: string,
    entry: RegistryEntry,
    raw: SessionGoalControlRequest,
  ): Promise<void> {
    const action = raw.action;
    if (action !== 'start' && action !== 'pause' && action !== 'resume' && action !== 'clear' && action !== 'status') {
      sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'action must be one of start|pause|resume|clear|status'));
      return;
    }
    const respond = async (extra: Record<string, unknown> = {}): Promise<void> => {
      const projection = await readGoalProjection(entry);
      emitGoalBrowserBridge(sessionId, projection);
      sendJson(res, 200, { sessionId, runtime: 'antigravity', action, accepted: true, ...extra, goal: projection });
    };

    if (action === 'status') {
      await respond({ note: 'read-only status' });
      return;
    }

    if (action === 'start') {
      const objective = typeof raw.objective === 'string' ? raw.objective.trim() : '';
      if (!objective) {
        sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, "action 'start' requires a non-empty objective"));
        return;
      }
      if (objective.length > 4000 || /[\n\r]/.test(objective)) {
        sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'objective must be a single line of at most 4000 characters'));
        return;
      }
      const verifyCommand = typeof raw.verifyCommand === 'string' && raw.verifyCommand.trim() !== ''
        ? raw.verifyCommand.trim()
        : undefined;
      if (verifyCommand !== undefined && /[\n\r]/.test(verifyCommand)) {
        sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'verifyCommand must be a single line'));
        return;
      }
      const maxRuns = typeof raw.maxTurns === 'number' && Number.isSafeInteger(raw.maxTurns) && raw.maxTurns > 0
        ? Math.min(Math.floor(raw.maxTurns), 100)
        : 100;
      const previous = await agyGoalStore.get(sessionId);
      getGoalIdStore().rotate(sessionId); // W2-a: a start is a new goal (new goalId)
      await agyGoalStore.patch(sessionId, {
        objective,
        verifyCommand,
        maxRuns,
        status: 'running',
        runs: 0,
        pausedReason: undefined,
        lastReason: undefined,
        verification: undefined,
        completedAt: null,
        clearedAt: undefined,
        consecutiveErrors: 0,
        // Lane C: a start opens a clean cycle, so no stale transient backoff.
        retryNotBefore: undefined,
        pendingContinuation: false,
        lastVerifiedTurnAt: undefined,
        autoContinue: raw.autoContinue !== false,
        createdAt: previous?.createdAt ?? Date.now(),
      });
      const busy = antigravityService.isRunning(sessionId);
      let settling = false;
      if (!busy) {
        const dispatched = await dispatchDetachedInternal(sessionId, buildAgyGoalStartPrompt(objective, verifyCommand !== undefined));
        const accepted = dispatched.statusCode === 200 || dispatched.statusCode === 202;
        if (!accepted && !goalDispatchRefusedAsBusy(dispatched)) {
          sendJson(res, dispatched.statusCode || 500, dispatched.body);
          return;
        }
        settling = !accepted;
      }
      await respond({
        note: busy || settling
          ? 'goal armed; the session is busy \u2014 the sweeper verifies the turn in flight and continues from there'
          : 'goal armed and start prompt dispatched; the sweeper verifies each completed turn and continues while unmet',
      });
      return;
    }

    if (action === 'pause') {
      const existing = await agyGoalStore.get(sessionId);
      if (!existing) {
        sendJson(res, 409, enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'no goal is armed for this session'));
        return;
      }
      await agyGoalStore.patch(sessionId, { status: 'paused', pausedReason: 'user', autoContinue: false });
      await respond({ note: 'auto-continue disarmed (server-side pause; the in-flight turn still settles)' });
      return;
    }

    if (action === 'resume') {
      const existing = await agyGoalStore.get(sessionId);
      if (!existing || existing.status === 'cleared') {
        sendJson(res, 409, enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'no goal is armed for this session'));
        return;
      }
      // A resume opens a fresh provider-error strike window (contract 1.58.3) and
      // drops any transient backoff (lane C): an operator who resumes wants the
      // continuation now, not at the old retry instant.
      await agyGoalStore.patch(sessionId, AGY_GOAL_RESUME_PATCH);
      let continuationDispatched = false;
      if (!antigravityService.isRunning(sessionId)) {
        const dispatched = await dispatchDetachedInternal(sessionId, buildAgyGoalContinuationPrompt(existing.objective, existing.verifyCommand !== undefined));
        const accepted = dispatched.statusCode === 200 || dispatched.statusCode === 202;
        if (!accepted && !goalDispatchRefusedAsBusy(dispatched)) {
          sendJson(res, dispatched.statusCode || 500, dispatched.body);
          return;
        }
        continuationDispatched = accepted;
      }
      // When the continuation could not be dispatched now (the session is still
      // finishing or settling a turn), the sweeper owes it: it dispatches once the
      // session settles, unless a newer completed turn supersedes it.
      await agyGoalStore.patch(sessionId, { pendingContinuation: !continuationDispatched });
      await respond({
        note: continuationDispatched
          ? 'auto-continue re-armed; continuation prompt dispatched'
          : 'auto-continue re-armed; the session is still finishing a turn \u2014 the sweeper continues from it and the next continuation is dispatched when that turn completes',
      });
      return;
    }

    // clear
    await agyGoalStore.patch(sessionId, { status: 'cleared', clearedAt: Date.now(), autoContinue: false, completedAt: null });
    await respond({ note: 'goal cleared' });
  }

  /** Contract 1.38.0: `/goal \u2026` typed at the antigravity prompt boundary is
   *  goal control, not a model prompt \u2014 it resolves even while the session is
   *  busy because control never needs the runtime process. */
  async function handleAgyGoalPromptControl(
    res: ServerResponse,
    sessionId: string,
    entry: RegistryEntry,
    goalCmd: AgyGoalCommand,
  ): Promise<void> {
    if (goalCmd.kind === 'status') {
      const projection = await readGoalProjection(entry);
      emitGoalBrowserBridge(sessionId, projection);
      sendJson(res, 200, { sessionId, runtime: 'antigravity', action: 'status', accepted: true, goal: projection });
      return;
    }
    const raw: SessionGoalControlRequest = goalCmd.kind === 'start'
      ? { action: 'start', objective: goalCmd.objective, verifyCommand: goalCmd.verifyCommand }
      : { action: goalCmd.kind };
    await handleSessionGoalControlAntigravity(res, sessionId, entry, raw);
  }

  /** Contract 1.68.0 — devin goal control (the antigravity server-owned manager, mirrored with Devin names). */
  async function handleSessionGoalControlDevin(
    res: ServerResponse,
    sessionId: string,
    entry: RegistryEntry,
    raw: SessionGoalControlRequest,
  ): Promise<void> {
    if (!devinService) {
      sendJson(res, 503, enrichedErrorBody(ErrorCode.RUNTIME_UNAVAILABLE, 'Devin runtime is not configured'));
      return;
    }
    const action = raw.action;
    if (action !== 'start' && action !== 'pause' && action !== 'resume' && action !== 'clear' && action !== 'status') {
      sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'action must be one of start|pause|resume|clear|status'));
      return;
    }
    const respond = async (extra: Record<string, unknown> = {}): Promise<void> => {
      const projection = await readGoalProjection(entry);
      emitGoalBrowserBridge(sessionId, projection);
      sendJson(res, 200, { sessionId, runtime: 'devin', action, accepted: true, ...extra, goal: projection });
    };

    if (action === 'status') {
      await respond({ note: 'read-only status' });
      return;
    }

    if (action === 'start') {
      const objective = typeof raw.objective === 'string' ? raw.objective.trim() : '';
      if (!objective) {
        sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, "action 'start' requires a non-empty objective"));
        return;
      }
      if (objective.length > 4000 || /[\n\r]/.test(objective)) {
        sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'objective must be a single line of at most 4000 characters'));
        return;
      }
      const verifyCommand = typeof raw.verifyCommand === 'string' && raw.verifyCommand.trim() !== ''
        ? raw.verifyCommand.trim()
        : undefined;
      if (verifyCommand !== undefined && /[\n\r]/.test(verifyCommand)) {
        sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'verifyCommand must be a single line'));
        return;
      }
      const maxRuns = typeof raw.maxTurns === 'number' && Number.isSafeInteger(raw.maxTurns) && raw.maxTurns > 0
        ? Math.min(Math.floor(raw.maxTurns), 100)
        : 100;
      const previous = await devinGoalStore.get(sessionId);
      getGoalIdStore().rotate(sessionId); // W2-a: a start is a new goal (new goalId)
      await devinGoalStore.patch(sessionId, {
        objective,
        verifyCommand,
        maxRuns,
        status: 'running',
        runs: 0,
        pausedReason: undefined,
        lastReason: undefined,
        verification: undefined,
        completedAt: null,
        clearedAt: undefined,
        consecutiveErrors: 0,
        pendingContinuation: false,
        lastVerifiedTurnAt: undefined,
        autoContinue: raw.autoContinue !== false,
        createdAt: previous?.createdAt ?? Date.now(),
      });
      const busy = devinService.isRunning(sessionId);
      let settling = false;
      if (!busy) {
        const dispatched = await dispatchDetachedInternal(sessionId, buildDevinGoalStartPrompt(objective, verifyCommand !== undefined));
        const accepted = dispatched.statusCode === 200 || dispatched.statusCode === 202;
        if (!accepted && !goalDispatchRefusedAsBusy(dispatched)) {
          sendJson(res, dispatched.statusCode || 500, dispatched.body);
          return;
        }
        settling = !accepted;
      }
      await respond({
        note: busy || settling
          ? 'goal armed; the session is busy — the sweeper verifies the turn in flight and continues from there'
          : 'goal armed and start prompt dispatched; the sweeper verifies each completed turn and continues while unmet',
      });
      return;
    }

    if (action === 'pause') {
      const existing = await devinGoalStore.get(sessionId);
      if (!existing) {
        sendJson(res, 409, enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'no goal is armed for this session'));
        return;
      }
      await devinGoalStore.patch(sessionId, { status: 'paused', pausedReason: 'user', autoContinue: false });
      await respond({ note: 'auto-continue disarmed (server-side pause; the in-flight turn still settles)' });
      return;
    }

    if (action === 'resume') {
      const existing = await devinGoalStore.get(sessionId);
      if (!existing || existing.status === 'cleared') {
        sendJson(res, 409, enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'no goal is armed for this session'));
        return;
      }
      // A resume opens a fresh provider-error strike window (contract 1.58.3).
      await devinGoalStore.patch(sessionId, { status: 'running', pausedReason: undefined, autoContinue: true, consecutiveErrors: 0 });
      let continuationDispatched = false;
      if (!devinService.isRunning(sessionId)) {
        // Contract 1.68.0: in a settling window the continuation queues (the
        // devin FIFO follow-up) rather than being refused and owed.
        const dispatched = await dispatchDetachedInternal(sessionId, buildDevinGoalContinuationPrompt(existing.objective, existing.verifyCommand !== undefined), { queueWhenBusy: true });
        const accepted = dispatched.statusCode === 200 || dispatched.statusCode === 202;
        if (!accepted && !goalDispatchRefusedAsBusy(dispatched)) {
          sendJson(res, dispatched.statusCode || 500, dispatched.body);
          return;
        }
        continuationDispatched = accepted;
      }
      // When the continuation could not be dispatched now (the session is still
      // finishing or settling a turn), the sweeper owes it: it dispatches once
      // the session settles, unless a newer completed turn supersedes it.
      await devinGoalStore.patch(sessionId, { pendingContinuation: !continuationDispatched });
      await respond({
        note: continuationDispatched
          ? 'auto-continue re-armed; continuation prompt dispatched'
          : 'auto-continue re-armed; the session is still finishing a turn — the sweeper continues from it and the next continuation is dispatched when that turn completes',
      });
      return;
    }

    // clear
    await devinGoalStore.patch(sessionId, { status: 'cleared', clearedAt: Date.now(), autoContinue: false, completedAt: null });
    await respond({ note: 'goal cleared' });
  }

  /** Contract 1.68.0: `/goal …` typed at the devin prompt boundary is goal
   *  control, not a model prompt — it resolves even while the session is busy
   *  because control never needs the runtime process (antigravity parity). */
  async function handleDevinGoalPromptControl(
    res: ServerResponse,
    sessionId: string,
    entry: RegistryEntry,
    goalCmd: DevinGoalCommand,
  ): Promise<void> {
    if (goalCmd.kind === 'status') {
      const projection = await readGoalProjection(entry);
      emitGoalBrowserBridge(sessionId, projection);
      sendJson(res, 200, { sessionId, runtime: 'devin', action: 'status', accepted: true, goal: projection });
      return;
    }
    const raw: SessionGoalControlRequest = goalCmd.kind === 'start'
      ? { action: 'start', objective: goalCmd.objective, verifyCommand: goalCmd.verifyCommand }
      : { action: goalCmd.kind };
    await handleSessionGoalControlDevin(res, sessionId, entry, raw);
  }

  /** Create-with-goal arming (contract 1.27.0). Never throws; reports honestly. */
  async function armGoalAfterCreate(
    sessionId: string,
    runtime: SessionRuntime,
    goal: NonNullable<CreateSessionRequest['goal']>,
  ): Promise<{ armed: boolean; note?: string; error?: string }> {
    try {
      if (runtime === 'pi') {
        const composed = composePiGoalCommand({ action: 'start', objective: goal.objective, maxTurns: goal.maxTurns, verifyCommand: goal.verifyCommand, minReviews: goal.minReviews, budgetTokens: goal.budgetTokens, budgetUsd: goal.budgetUsd });
        if (!composed.ok) return { armed: false, error: composed.error.message };
        const dispatched = await dispatchDetachedInternal(sessionId, composed.command);
        if (dispatched.statusCode !== 200 && dispatched.statusCode !== 202) return { armed: false, error: 'goal dispatch failed' };
        return { armed: true, note: 'goal dispatched detached; the goal loop owns subsequent turns' };
      }
      if (runtime === 'claude') {
        getGoalIdStore().rotate(sessionId);
        await claudeGoalStore.patch(sessionId, { autoContinue: goal.autoContinue !== false, nudges: 0, exhaustedAt: undefined, clearedAt: undefined });
        const dispatched = await dispatchDetachedInternal(sessionId, `/goal ${goal.objective}`);
        if (dispatched.statusCode !== 200 && dispatched.statusCode !== 202) return { armed: false, error: 'goal dispatch failed' };
        return { armed: true, note: 'goal dispatched detached; poll GET /goal or watch goal_end' };
      }
      if (runtime === 'antigravity') {
        const verifyCommand = typeof goal.verifyCommand === 'string' && goal.verifyCommand.trim() !== '' ? goal.verifyCommand.trim() : undefined;
        const maxRuns = typeof goal.maxTurns === 'number' && goal.maxTurns > 0 ? Math.min(Math.floor(goal.maxTurns), 100) : 100;
        const previous = await agyGoalStore.get(sessionId);
        getGoalIdStore().rotate(sessionId);
        await agyGoalStore.patch(sessionId, {
          objective: goal.objective,
          verifyCommand,
          maxRuns,
          status: 'running',
          runs: 0,
          pausedReason: undefined,
          lastReason: undefined,
          verification: undefined,
          completedAt: null,
          clearedAt: undefined,
          consecutiveErrors: 0,
          pendingContinuation: false,
          lastVerifiedTurnAt: undefined,
          autoContinue: true,
          createdAt: previous?.createdAt ?? Date.now(),
        });
        const dispatched = await dispatchDetachedInternal(sessionId, buildAgyGoalStartPrompt(goal.objective, verifyCommand !== undefined));
        if (dispatched.statusCode !== 200 && dispatched.statusCode !== 202) return { armed: false, error: 'goal dispatch failed' };
        return { armed: true, note: 'goal armed and start prompt dispatched; the sweeper continues while unmet' };
      }
      if (runtime === 'devin') {
        const verifyCommand = typeof goal.verifyCommand === 'string' && goal.verifyCommand.trim() !== '' ? goal.verifyCommand.trim() : undefined;
        const maxRuns = typeof goal.maxTurns === 'number' && goal.maxTurns > 0 ? Math.min(Math.floor(goal.maxTurns), 100) : 100;
        const previous = await devinGoalStore.get(sessionId);
        getGoalIdStore().rotate(sessionId);
        await devinGoalStore.patch(sessionId, {
          objective: goal.objective,
          verifyCommand,
          maxRuns,
          status: 'running',
          runs: 0,
          pausedReason: undefined,
          lastReason: undefined,
          verification: undefined,
          completedAt: null,
          clearedAt: undefined,
          consecutiveErrors: 0,
          pendingContinuation: false,
          lastVerifiedTurnAt: undefined,
          autoContinue: true,
          createdAt: previous?.createdAt ?? Date.now(),
        });
        const dispatched = await dispatchDetachedInternal(sessionId, buildDevinGoalStartPrompt(goal.objective, verifyCommand !== undefined));
        if (dispatched.statusCode !== 200 && dispatched.statusCode !== 202) return { armed: false, error: 'goal dispatch failed' };
        return { armed: true, note: 'goal armed and start prompt dispatched; the sweeper continues while unmet' };
      }
      if (runtime === 'commandcode') {
        const record = await commandCodeService?.findSession(sessionId);
        if (!record || !commandCodeService?.isGoalReady?.()) return { armed: false, error: 'goal-runner mod unavailable' };
        getGoalIdStore().rotate(sessionId);
        await commandCodeService.goalStore.arm(sessionId, {
          objective: goal.objective,
          maxTurns: goal.maxTurns ?? 100,
          verifier: goal.verifyCommand ? 'command' : 'model',
          verifyCommand: goal.verifyCommand ?? '',
          modelVerifier: goal.modelVerifier ?? 'meta/muse-spark-1.2-contributor',
          autoContinue: goal.autoContinue !== false,
        });
        return { armed: true, note: 'goal armed; applies at the first prompt' };
      }
      return { armed: false, error: `goal is not supported for runtime '${runtime}'` };
    } catch (error) {
      return { armed: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Last published Command Code goal projection signature per session (change detection). */
  const commandCodeGoalSignatures = new Map<string, string>();

  async function publishCommandCodeGoalStateIfChanged(sessionId: string): Promise<void> {
    try {
      if (!commandCodeService) return;
      const entry = await commandCodeService.findSession(sessionId);
      if (!entry) return;
      const projection = await readCommandCodeGoalProjection(entry);
      const signature = JSON.stringify([projection.status, projection.objective, projection.completedAt, projection.pausedReason, projection.lastReason]);
      if (commandCodeGoalSignatures.get(sessionId) === signature) return;
      commandCodeGoalSignatures.set(sessionId, signature);
      const timestamp = Date.now();
      broker.publish(sessionId, { type: 'goal_state', timestamp, data: projection } as NormalizedEvent);
      emitGoalBrowserBridge(sessionId, projection);
      if ((projection.status === 'achieved' || projection.status === 'failed' || projection.status === 'cleared')
        && commandCodeGoalSignatures.get(`${sessionId}:terminal`) !== projection.status) {
        commandCodeGoalSignatures.set(`${sessionId}:terminal`, projection.status);
        broker.publish(sessionId, { type: 'goal_end', timestamp, data: projection } as NormalizedEvent);
      } else if (!(projection.status === 'achieved' || projection.status === 'failed' || projection.status === 'cleared')) {
        commandCodeGoalSignatures.delete(`${sessionId}:terminal`);
      }
    } catch { /* non-fatal */ }
  }

  async function readClaudeGoalProjection(entry: RegistryEntry): Promise<SessionGoalProjection> {
    // User-triggered reads (routes, control responses) are always fresh.
    return getGoalIdStore().stamp(entry.id, await readClaudeGoalProjectionUncached(entry));
  }

  /**
   * Nudger-sweep read with an mtime-keyed cache (2026-09-03 defect batch).
   * The sweep runs every interval over ALL supported claude sessions; without
   * this it re-read every transcript each tick (measured on production:
   * ~4.4 [Goal] log lines/s and hundreds of transcript reads per sweep).
   * A projection is a pure function of (transcript content, control record);
   * control-record writes invalidate the session via the store's onWrite hook.
   */
  async function readClaudeGoalProjectionCached(entry: RegistryEntry): Promise<SessionGoalProjection> {
    if (entry.claudeProfileBackend === 'channel' || !entry.claudeSessionId) {
      return readClaudeGoalProjectionUncached(entry);
    }
    const transcriptPath = resolveClaudeTranscriptPath(entry.cwd, entry.claudeSessionId, claudeProjectsDir);
    let transcriptMtimeMs = 0;
    try {
      transcriptMtimeMs = (await stat(transcriptPath)).mtimeMs;
    } catch { /* missing transcript: mtime 0, still cached */ }
    const cached = claudeGoalSweepCache.get(entry.id, String(transcriptMtimeMs));
    if (cached) return cached;
    const projection = await readClaudeGoalProjectionUncached(entry);
    claudeGoalSweepCache.set(entry.id, String(transcriptMtimeMs), projection);
    return projection;
  }

  async function readClaudeGoalProjectionUncached(entry: RegistryEntry): Promise<SessionGoalProjection> {
    logger.debug(`[Goal] reading claude transcript sessionId=${entry.id} claudeSessionId=${entry.claudeSessionId ?? 'none'} projectsRoot=${claudeProjectsDir} backend=${entry.claudeProfileBackend ?? 'default'}`);
    // Native /goal works on every backend that runs the local CLI (direct and
    // SDK subscription share the transcript layout). Only the remote channel
    // process cannot do goals.
    if (entry.claudeProfileBackend === 'channel' || !entry.claudeSessionId) {
      return { supported: false, status: 'unknown' };
    }
    const transcriptPath = resolveClaudeTranscriptPath(entry.cwd, entry.claudeSessionId, claudeProjectsDir);
    const statuses = await readClaudeGoalStatuses(transcriptPath);
    const control = await claudeGoalStore.get(entry.id);
    // Goal-bearing transcripts are rare; only they justify info-level logging.
    const log = statuses.length > 0 ? logger.info.bind(logger) : logger.debug.bind(logger);
    log(`[Goal] claude statuses=${statuses.length} path=${transcriptPath} control=${JSON.stringify(control ?? {})} lastTs=${statuses.at(-1)?.timestampMs ?? 'none'}`);
    return projectClaudeGoal(statuses, {
      autoContinue: control?.autoContinue,
      clearedAt: control?.clearedAt,
      nudges: control?.nudges,
    });
  }

  async function handleGetSessionGoal(
    _req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
  ): Promise<void> {
    const commandCodeEntry = await commandCodeService?.findSession(sessionId);
    if (commandCodeEntry) {
      const projection = await readCommandCodeGoalProjection(commandCodeEntry);
      sendJson(res, 200, { sessionId, runtime: 'commandcode', ...projection });
      return;
    }
    const entry = await getNonCommandCodeRegistryEntry(sessionId);
    if (!entry) {
      sendJson(res, 404, enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, 'Session not found'));
      return;
    }
    const projection = await readGoalProjection(entry);
    sendJson(res, 200, { sessionId, runtime: entry.sdkType, ...projection });
  }

  async function readCommandCodeGoalProjection(entry: CommandCodeInternalSessionRecord): Promise<SessionGoalProjection> {
    const modAvailable = commandCodeService?.isGoalReady?.() ?? false;
    const [record, modState] = await Promise.all([
      commandCodeService?.goalStore.get(entry.sessionId) ?? null,
      commandCodeService?.readGoalModState(entry.sessionId) ?? null,
    ]);
    return getGoalIdStore().stamp(entry.sessionId, projectCommandCodeGoal(record as Parameters<typeof projectCommandCodeGoal>[0], modState, modAvailable));
  }

  async function handleSessionGoalControlClaude(
    res: ServerResponse,
    sessionId: string,
    entry: RegistryEntry,
    raw: SessionGoalControlRequest,
  ): Promise<void> {
    if (entry.claudeProfileBackend === 'channel' || !entry.claudeSessionId) {
      sendJson(res, 400, enrichedErrorBody(ErrorCode.UNSUPPORTED_OPERATION, `Claude backend '${entry.claudeProfileBackend ?? 'default'}' does not support goals`));
      return;
    }
    const action = raw.action;
    const respond = async (extra: Record<string, unknown> = {}): Promise<void> => {
      const projection = await readClaudeGoalProjection(entry);
      sendJson(res, 200, { sessionId, runtime: 'claude', action, accepted: true, ...extra, goal: projection });
    };

    const publishGoalState = async (): Promise<void> => {
      const projection = await readClaudeGoalProjection(entry);
      try {
        broker.publish(sessionId, { type: 'goal_state', timestamp: Date.now(), data: projection } as NormalizedEvent);
        emitGoalBrowserBridge(sessionId, projection);
      } catch { /* non-fatal */ }
    };

    if (action === 'pause') {
      // Server-side semantics: disarm the auto-continue nudger. The upstream CLI
      // has no pause; an in-flight turn still settles, but nothing re-arms it.
      await claudeGoalStore.patch(sessionId, { autoContinue: false });
      await publishGoalState();
      await respond({ note: 'auto-continue disarmed (server-side pause; Claude has no native pause)' });
      return;
    }
    if (action === 'resume') {
      await claudeGoalStore.patch(sessionId, { autoContinue: true, exhaustedAt: undefined });
      await dispatchDetachedInternal(sessionId, CLAUDE_GOAL_CONTINUATION_PROMPT);
      await publishGoalState();
      await respond({ note: 'auto-continue re-armed; continuation prompt dispatched' });
      return;
    }
    const composed = composeClaudeGoalCommand(raw ?? {});
    if (!composed.ok) {
      sendJson(res, 400, enrichedErrorBody(composed.error.code as ErrorCode, composed.error.message));
      return;
    }
    if (composed.action === 'start') {
      getGoalIdStore().rotate(sessionId); // W2-a: a start is a new goal (new goalId)
      await claudeGoalStore.patch(sessionId, { autoContinue: true, nudges: 0, lastNudgeAt: undefined, exhaustedAt: undefined, clearedAt: undefined });
    }
    if (composed.action === 'clear') {
      // The CLI leaves no tombstone attachment on /goal clear — mark the
      // moment so stale unmet attachments are not read as a live goal.
      await claudeGoalStore.patch(sessionId, { clearedAt: Date.now(), nudges: 0, exhaustedAt: undefined });
    }
    // Detached dispatch: the CLI goal loop holds query() open until the goal
    // settles, so a start/clear MUST NOT block the HTTP response.
    const dispatched = await dispatchDetachedInternal(sessionId, composed.command);
    if (dispatched.statusCode !== 200 && dispatched.statusCode !== 202) {
      sendJson(res, dispatched.statusCode || 500, dispatched.body);
      return;
    }
    await respond({
      receipt: typeof dispatched.body.runId === 'string'
        ? { runId: dispatched.body.runId, status: dispatched.body.status ?? null, dispatchMode: dispatched.body.dispatchMode ?? null }
        : null,
      note: 'goal prompt dispatched detached; the CLI loop blocks until the goal settles — poll GET /goal or watch goal_end',
    });
  }

  async function handleSessionGoalControlCommandCode(
    res: ServerResponse,
    entry: CommandCodeInternalSessionRecord,
    raw: SessionGoalControlRequest,
  ): Promise<void> {
    const sessionId = entry.sessionId;
    if (!commandCodeService?.isGoalReady?.()) {
      sendJson(res, 501, enrichedErrorBody(ErrorCode.UNSUPPORTED_OPERATION, 'Command Code goal-runner mod is not provisioned on this host'));
      return;
    }
    const action = raw?.action;
    if (action !== 'start' && action !== 'pause' && action !== 'resume' && action !== 'clear') {
      sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'action must be one of start|pause|resume|clear'));
      return;
    }
    const respond = async (extra: Record<string, unknown> = {}): Promise<void> => {
      const projection = await readCommandCodeGoalProjection(entry);
      emitGoalBrowserBridge(sessionId, projection);
      sendJson(res, 200, { sessionId, runtime: 'commandcode', action, accepted: true, ...extra, goal: projection });
    };

    if (action === 'start') {
      const objective = typeof raw.objective === 'string' ? raw.objective.trim() : '';
      if (!objective) {
        sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, "action 'start' requires a non-empty objective"));
        return;
      }
      if (objective.length > 4000 || /[\n\r]/.test(objective)) {
        sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'objective must be a single line of at most 4000 characters'));
        return;
      }
      const verifier = raw.verifyCommand ? 'command' : 'model';
      getGoalIdStore().rotate(sessionId);
      await commandCodeService.goalStore.arm(sessionId, {
        objective,
        maxTurns: typeof raw.maxTurns === 'number' && raw.maxTurns > 0 ? Math.min(Math.floor(raw.maxTurns), 100) : 100,
        verifier,
        verifyCommand: raw.verifyCommand,
        modelVerifier: verifier === 'model' ? 'meta/muse-spark-1.2-contributor' : '',
        autoContinue: true,
      });
      attachCommandCodeObserverIfNeeded(sessionId);
      const busy = commandCodeService.isRunning(sessionId);
      if (!busy) {
        const dispatched = await dispatchDetachedInternal(sessionId, `Work toward your active goal: ${objective}`);
        if (dispatched.statusCode !== 200 && dispatched.statusCode !== 202) {
          sendJson(res, dispatched.statusCode || 500, dispatched.body);
          return;
        }
      }
      await respond({
        note: busy
          ? 'goal armed; it will apply at the next prompt (Command Code runs are per-prompt processes)'
          : 'goal armed and run dispatched; the goal-runner mod verifies completion and continues while unverified',
      });
      return;
    }
    if (action === 'pause') {
      await commandCodeService.goalStore.patch(sessionId, { status: 'paused', pausedReason: 'user', autoContinue: false });
      await commandCodeService.writeGoalControl(sessionId, 'pause');
      await respond({ note: 'pause signalled to the goal-runner mod and recorded server-side' });
      return;
    }
    if (action === 'resume') {
      await commandCodeService.goalStore.patch(sessionId, { status: 'running', pausedReason: undefined, autoContinue: true });
      await commandCodeService.writeGoalControl(sessionId, 'resume');
      attachCommandCodeObserverIfNeeded(sessionId);
      if (!commandCodeService.isRunning(sessionId)) {
        const record = await commandCodeService.goalStore.get(sessionId);
        if (record?.objective) {
          await dispatchDetachedInternal(sessionId, `Work toward your active goal: ${record.objective}`);
        }
      }
      await respond({ note: 'goal re-armed; continuation run dispatched' });
      return;
    }
    // clear
    await commandCodeService.goalStore.patch(sessionId, { status: 'cleared', clearedAt: Date.now(), autoContinue: false });
    await commandCodeService.writeGoalControl(sessionId, 'clear');
    await respond({ note: 'goal cleared' });
  }

  /**
   * Contract 1.45.0 Phase 2: one-shot goal-control inspections keyed by
   * session id. handleSessionGoalControl registers an inspection (idle
   * sessions only) before dispatching the composed /goal command; the Pi
   * slash-command completion consumes it and evaluates whether the requested
   * transition actually applied.
   */
  const piGoalCompletionInspections = new Map<string, {
    action: GoalAction;
    requestedObjective?: string;
    before: SessionGoalProjection;
    outcome?: { evaluation: GoalTransitionOutcome; after: SessionGoalProjection };
  }>();

  /**
   * Contract 1.45.0 Phase 4b: resolve the Pi ownership gate before an action
   * touches a session. Proceeds for owned/unmanaged/unknown snapshots,
   * refuses (409, pre-dispatch, no run created) while a live foreign owner or
   * a handing-off lease holds the session, and performs the dispose→rehydrate
   * recovery — restoring pins and the model binding — when the recorded owner
   * is dead (a recycled pid counts as dead per owner correction C1). Liveness
   * uncertainty fails closed.
   */
  async function resolvePiOwnershipGate(
    entry: RegistryEntry,
  ): Promise<{ ok: true } | { ok: false; response: Record<string, unknown> }> {
    if (entry.sdkType !== 'pi') return { ok: true };
    const snapshot = readPiOwnershipStatus(entry.path);
    const leaseRecord = readPiLeaseRecord(entry.path);
    const decision = decidePiOwnershipAction(snapshot, leaseRecord);

    if (decision.action === 'proceed') return { ok: true };

    if (decision.action === 'refuse_live') {
      logger.warn(`[Ownership] Refusing ${entry.id} action: live owner pid=${decision.ownerPid ?? 'unknown'} mode=${decision.ownerMode ?? 'unknown'} uncertain=${decision.uncertain === true}`);
      return { ok: false, response: {
        error: decision.uncertain
          ? 'Pi session ownership could not be verified; failing closed'
          : 'Pi session is owned by another live runtime',
        code: ErrorCode.SESSION_OWNED_BY_OTHER_RUNTIME,
        ownerPid: decision.ownerPid,
        ownerMode: decision.ownerMode,
        reason: decision.reason,
        ...(decision.handoffAvailable ? { handoffAvailable: true } : {}),
        hint: decision.handoffAvailable
          ? 'The lease is offered for handoff; run /autocompact75 claim in the target runtime for an intentional transfer.'
          : 'Stop the other runtime or hand the session off intentionally, then retry.',
        ownership: { status: decision.status, reason: decision.reason, ownerPid: decision.ownerPid, ownerMode: decision.ownerMode },
      } };
    }

    // recover: fenced with a dead, recycled, or absent owner. The manager's
    // recoverSession is single-flight: concurrent actions on the same session
    // share ONE dispose→rehydrate, then each proceeds against the rehydrated
    // session.
    logger.warn(`[Ownership] Fenced Pi session with a dead/absent owner — recovering: ${entry.id} path=${entry.path}`);
    await multiSessionManager.recoverSession(entry.path);
    const rehydrated = multiSessionManager.getAgentSession(entry.path);
    if (rehydrated) {
      try {
        await ensurePiModelBinding(entry.id, entry, rehydrated);
      } catch (bindingError) {
        logger.warn(`[Ownership] Recovery rehydration could not re-apply the model binding for ${entry.id}: ${bindingError instanceof Error ? bindingError.message : String(bindingError)}`);
      }
    }
    // Give the extension's startup acquisition a bounded chance to publish.
    const publishDeadline = Date.now() + 1_500;
    let after = readPiOwnershipStatus(entry.path);
    while (after.status === 'conflict' && Date.now() < publishDeadline) {
      await delay(50);
      after = readPiOwnershipStatus(entry.path);
    }
    if (after.status === 'owned' || after.status === 'unknown' || after.status === 'unmanaged') {
      logger.info(`[Ownership] Recovery succeeded for ${entry.id}: status=${after.status}`);
      return { ok: true };
    }
    logger.warn(`[Ownership] Recovery left ${entry.id} fenced: status=${after.status} reason=${after.reason ?? 'unknown'}`);
    return { ok: false, response: {
      error: 'Pi session is fenced and remained fenced after a recovery attempt',
      code: ErrorCode.SESSION_FENCED,
      reason: after.reason,
      ownership: { status: after.status, reason: after.reason, ownerPid: after.ownerPid, ownerMode: after.ownerMode },
    } };
  }

  async function handleSessionGoalControl(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
  ): Promise<void> {
    const raw = await readJsonBody<SessionGoalControlRequest>(req);
    const commandCodeEntry = await commandCodeService?.findSession(sessionId);
    if (commandCodeEntry) {
      await handleSessionGoalControlCommandCode(res, commandCodeEntry, raw ?? {});
      return;
    }
    const entry = await getNonCommandCodeRegistryEntry(sessionId);
    if (!entry) {
      sendJson(res, 404, enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, 'Session not found'));
      return;
    }

    if (entry.sdkType === 'claude') {
      await handleSessionGoalControlClaude(res, sessionId, entry, raw ?? {});
      return;
    }

    if (entry.sdkType === 'antigravity') {
      await handleSessionGoalControlAntigravity(res, sessionId, entry, raw ?? {});
      return;
    }

    if (entry.sdkType === 'devin') {
      await handleSessionGoalControlDevin(res, sessionId, entry, raw ?? {});
      return;
    }

    // Contract 1.45.0 Phase 4b: ownership gate before the command dispatch.
    if (entry.sdkType === 'pi') {
      const gate = await resolvePiOwnershipGate(entry);
      if (!gate.ok) {
        sendJson(res, 409, gate.response);
        return;
      }
    }

    // Contract 1.45.0 round 2: the Internal API is non-interactive — callers
    // cannot answer goal-engine confirmations. Clear defaults to force
    // (--yes); start replaces only when the caller asks (replace:true).
    const controlRequest: SessionGoalControlRequest = { ...(raw ?? {}) };
    if (controlRequest.action === 'clear' && controlRequest.force === undefined) {
      controlRequest.force = true;
    }
    const composed = composePiGoalCommand(controlRequest);
    if (!composed.ok) {
      sendJson(res, 400, enrichedErrorBody(composed.error.code as ErrorCode, composed.error.message));
      return;
    }
    if (entry.sdkType !== 'pi') {
      sendJson(res, 400, enrichedErrorBody(ErrorCode.UNSUPPORTED_OPERATION, `Runtime '${entry.sdkType}' does not support slash-command goal control`));
      return;
    }

    // Contract 1.45.0 Phase 2: on an idle session the command executes at the
    // slash-command boundary, so the transition is verifiable synchronously.
    // On a busy session the command rides the running turn and the goal state
    // may legitimately lag — the historical accepted shape is kept there.
    const before = await readProjectPiGoalState(entry.path);
    const busy = isSessionBusy(entry);
    const inspection = !busy
      ? (() => {
          const record = {
            action: composed.action,
            requestedObjective: composed.action === 'start' ? controlRequest.objective : undefined,
            before,
            outcome: undefined as { evaluation: GoalTransitionOutcome; after: SessionGoalProjection } | undefined,
          };
          piGoalCompletionInspections.set(sessionId, record);
          return record;
        })()
      : undefined;

    try {
      // H2s (contract 1.58.2): a goal START on a busy session must not hold
      // the HTTP response. The composed command still rides the running turn
      // as an attached slash pass-through (a detached slash command on a busy
      // session is refused), but the engine's start handler awaits the session
      // going idle before its first goal run — awaiting the pipeline here held
      // the response for the whole busy turn (wave 3 observed ~38 min).
      // C1 (correction 03): the preflight and the dispatch are ONE acceptance
      // boundary. The route responds only after the inner pipeline either
      // refused (its status, Retry-After and body are forwarded verbatim, as
      // the blocking path would) or passed its last pre-dispatch refusal point
      // (the run receipt is markStarted and the runtime dispatch is about to
      // begin). It never waits for the busy turn or the goal to finish. The
      // historical accepted shape is kept (receipt null: the inner run belongs
      // to the detached-from-response dispatch; goal is the projection at
      // response time). The engine persists the goal file at the command
      // boundary, so the goal starts when the session settles; callers poll
      // GET /sessions/:id/goal or watch goal_state/goal_end.
      if (busy && composed.action === 'start') {
        // A compacting session refuses every input — answer that refusal here
        // (synchronously, as the blocking path forwards it) instead of
        // accepting-then-losing the start.
        const busyRefusal = piBusyRefusal(entry, 'prompt');
        if (busyRefusal) {
          res.setHeader('Retry-After', String(admission.snapshot().retryAfterSeconds));
          sendJson(res, 409, enrichedErrorBody(ErrorCode.SESSION_BUSY, busyRefusal.detail));
          return;
        }
        const capture = createCaptureResponse();
        let signalAccepted: () => void = () => undefined;
        const accepted = new Promise<void>((resolve) => { signalAccepted = resolve; });
        const innerDispatch = handleSendPrompt(synthesizePromptRequest(composed.command), capture, sessionId, { onDispatchAccepted: signalAccepted });
        innerDispatch.catch((error: unknown) => {
          logger.errorObject(`Busy-session goal start dispatch failed for ${sessionId}`, error);
        });
        // Correction 04: the inner pipeline's settlement is a third race arm —
        // if it rejects (an exception escaping before onDispatchAccepted and
        // before any refusal is written) or settles with neither acceptance nor
        // a response, neither arm above would fire and the HTTP request would
        // hang forever. Answer 500 INTERNAL_ERROR, as the blocking path's
        // handler (server.ts top-level catch) would.
        const innerSettled = innerDispatch.then(() => 'settled' as const, () => 'settled' as const);
        const outcome = await Promise.race([
          accepted.then(() => 'accepted' as const),
          capture.ended.then(() => 'refused' as const),
          innerSettled.then(() => 'error' as const),
        ]);
        // An inner pipeline that wrote its refusal and then settled resolves
        // both arms; forward the refusal rather than relying on arm ordering.
        if (outcome === 'error' && capture.body === undefined) {
          sendJson(res, 500, { error: 'Internal API request failed.', code: ErrorCode.INTERNAL_ERROR });
          return;
        }
        if (outcome === 'refused' || outcome === 'error') {
          // Forward the inner refusal exactly as the blocking path would.
          const retryAfter = capture.headers['retry-after'];
          if (retryAfter !== undefined) res.setHeader('Retry-After', retryAfter);
          let refusalBody: unknown = capture.body;
          try { refusalBody = JSON.parse(capture.body); } catch { /* non-JSON body forwarded as-is */ }
          sendJson(res, capture.statusCode || 500, refusalBody);
          return;
        }
        const after = getGoalIdStore().stamp(entry.path, await readProjectPiGoalState(entry.path));
        sendJson(res, 200, {
          sessionId,
          runtime: 'pi',
          action: composed.action,
          accepted: true,
          receipt: null,
          goal: after,
        });
        return;
      }

      // Reuse the entire prompt pipeline (injection check, receipts, admission,
      // busy pass-through) by dispatching the composed slash command internally.
      const innerRes = createCaptureResponse();
      await handleSendPrompt(synthesizePromptRequest(composed.command), innerRes, sessionId);

      let inner: Record<string, unknown> = {};
      try { inner = JSON.parse(innerRes.body) as Record<string, unknown>; } catch { /* non-JSON body forwarded below */ }

      const afterRaw = await readProjectPiGoalState(entry.path);
      const after = getGoalIdStore().stamp(entry.path, afterRaw);

      if (inspection?.outcome?.evaluation.failure) {
        // The receipt already ended failed (GOAL_ACTION_NOT_APPLIED); answer
        // with the observed goal and the extension's own warning text.
        sendJson(res, 409, {
          sessionId,
          runtime: 'pi',
          action: composed.action,
          accepted: false,
          applied: false,
          error: `Goal action '${composed.action}' did not apply: ${inspection.outcome.evaluation.reason}`,
          code: ErrorCode.GOAL_ACTION_NOT_APPLIED,
          observedGoal: inspection.outcome.after,
          extensionWarnings: multiSessionManager.getExtensionUiNotifications?.(entry.path, Date.now() - 120_000) ?? [],
          receipt: {
            runId: typeof inner.runId === 'string' ? inner.runId : null,
            status: 'failed',
            errorCode: ErrorCode.GOAL_ACTION_NOT_APPLIED,
          },
        });
        return;
      }

      if (innerRes.statusCode !== 200 && innerRes.statusCode !== 202) {
        // Forward pipeline refusals verbatim — they are already contracted shapes.
        sendJson(res, innerRes.statusCode || 500, inner);
        return;
      }

      if (inspection?.outcome) {
        if (inspection.outcome.evaluation.applied) {
          sendJson(res, 200, {
            sessionId,
            runtime: 'pi',
            action: composed.action,
            accepted: true,
            applied: true,
            receipt: typeof inner.runId === 'string'
              ? { runId: inner.runId, status: inner.status ?? null, dispatchMode: inner.dispatchMode ?? null }
              : null,
            goal: after,
          });
          return;
        }
        // Honest no-op: the desired end state already held (never a fake completed).
        sendJson(res, 200, {
          sessionId,
          runtime: 'pi',
          action: composed.action,
          accepted: true,
          applied: false,
          reason: inspection.outcome.evaluation.reason ?? 'already_inactive',
          receipt: typeof inner.runId === 'string'
            ? { runId: inner.runId, status: inner.status ?? null, dispatchMode: inner.dispatchMode ?? null }
            : null,
          goal: after,
        });
        return;
      }

      sendJson(res, 200, {
        sessionId,
        runtime: 'pi',
        action: composed.action,
        accepted: true,
        receipt: typeof inner.runId === 'string'
          ? { runId: inner.runId, status: inner.status ?? null, dispatchMode: inner.dispatchMode ?? null }
          : null,
        goal: after,
      });
    } finally {
      piGoalCompletionInspections.delete(sessionId);
    }
  }

  async function handleRespondApproval(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
    requestId: string,
  ): Promise<void> {
    const body = await readJsonBody<ApprovalResponseRequest>(req);
    if (!body || typeof body.approved !== 'boolean') {
      sendJson(res, 400, { error: 'approved is required', code: ErrorCode.INVALID_REQUEST });
      return;
    }

    if (await commandCodeService?.findSession(sessionId)) {
      sendJson(res, 400, enrichedErrorBody(ErrorCode.UNSUPPORTED_OPERATION, 'Approvals are not supported for Command Code'));
      return;
    }
    const entry = await getNonCommandCodeRegistryEntry(sessionId);
    if (!entry) {
      sendJson(res, 404, enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, 'Session not found'));
      return;
    }

    try {
      if (entry.sdkType === 'claude') {
        const resolvedKey = typeof claudeService.resolveAskUserQuestionKey === 'function'
          ? claudeService.resolveAskUserQuestionKey(requestId)
          : undefined;
        const pendingByLegacyKey = typeof claudeService.isPendingAskUserQuestion === 'function'
          && claudeService.isPendingAskUserQuestion(requestId);
        const questionKey = resolvedKey ?? (pendingByLegacyKey
          ? { requestId, toolCallId: requestId, sessionId }
          : undefined);

        if (questionKey) {
          // A globally valid question id is not authority to answer it through
          // another session's route.
          if (questionKey.sessionId !== sessionId) {
            sendJson(res, 404, enrichedErrorBody(ErrorCode.APPROVAL_REQUEST_NOT_FOUND, 'Approval request not found for this session'));
            return;
          }
          const isCancel = body.cancelled === true;
          const answersError = validateStringRecord(body.answers, 'answers');
          const annotationsError = validateAskUserQuestionAnnotations(body.annotations);
          if (!isCancel && (answersError || annotationsError)) {
            sendJson(res, 400, { error: answersError ?? annotationsError, code: ErrorCode.INVALID_REQUEST });
            return;
          }
          const resolution: { answers?: Record<string, string>; annotations?: Record<string, { preview?: string; notes?: string }>; cancelled?: boolean } = {};
          if (isCancel) resolution.cancelled = true;
          else {
            if (body.answers) resolution.answers = body.answers;
            if (body.annotations) resolution.annotations = body.annotations;
          }
          const resolved = claudeService.respondToAskUserQuestion(questionKey.requestId, resolution);
          if (!resolved) {
            logger.warn(`AskUserQuestion response ignored because request is no longer pending: ${questionKey.requestId}`);
            sendJson(res, 409, enrichedErrorBody(ErrorCode.ASK_ALREADY_CLOSED,
              'That question already closed, so the answer was not delivered to the assistant.'));
            return;
          }
          const closeReason = isCancel ? 'cancelled' : 'answered';
          broker.publish(sessionId, {
            type: 'ask_user_question_closed',
            sessionId,
            timestamp: Date.now(),
            data: {
              requestId: questionKey.requestId,
              toolCallId: questionKey.toolCallId,
              reason: closeReason,
            },
          });
          logger.info(`AskUserQuestion resolved: session=${sessionId} requestId=${questionKey.requestId} toolCallId=${questionKey.toolCallId}`);
          sendJson(res, 200, {
            success: true,
            approved: body.approved,
            resolved: true,
            kind: 'ask_user_question',
            sessionId,
            requestId: questionKey.requestId,
            toolCallId: questionKey.toolCallId,
          } satisfies ApprovalResponseResult);
          return;
        }

        if (typeof claudeService.wasRecentlyResolvedAskUserQuestion === 'function'
          && claudeService.wasRecentlyResolvedAskUserQuestion(requestId)) {
          sendJson(res, 409, enrichedErrorBody(ErrorCode.ASK_ALREADY_CLOSED,
            'That question already closed, so the answer was not delivered to the assistant.'));
          return;
        }
        if (typeof claudeService.hasChannelSession === 'function'
          && claudeService.hasChannelSession(sessionId)) {
          claudeService.sendPermissionResponse(sessionId, requestId, body.approved);
        } else {
          sendJson(res, 404, enrichedErrorBody(ErrorCode.APPROVAL_REQUEST_NOT_FOUND, 'Approval request not found for this session'));
          return;
        }
      } else if (entry.sdkType === 'opencode') {
        await opencodeService.replyPermission(sessionId, requestId, body.approved);
      } else {
        sendJson(res, 400, enrichedErrorBody(ErrorCode.UNSUPPORTED_OPERATION, 'Approval responses are not supported for Pi sessions'));
        return;
      }

      sendJson(res, 200, {
        success: true,
        approved: body.approved,
      } satisfies ApprovalResponseResult);
    } catch (err) {
      logger.errorObject('Approval response failed', err);
      sendJson(res, 500, { error: 'Approval response failed', code: ErrorCode.INTERNAL_ERROR });
    }
  }

  async function abortRuntimeTurn(sessionId: string, runtime: SessionRuntime): Promise<void> {
    if (runtime === 'commandcode') {
      await commandCodeService?.abort(sessionId);
      return;
    }
    if (runtime === 'claude') {
      claudeService.abort(sessionId);
      return;
    }
    if (runtime === 'opencode') {
      opencodeService.abort(sessionId);
      return;
    }
    if (runtime === 'antigravity') {
      antigravityService.abort(sessionId);
      return;
    }
    if (runtime === 'devin') {
      devinService?.abort(sessionId);
      return;
    }
    const entry = await getNonCommandCodeRegistryEntry(sessionId);
    const agentSession = entry ? multiSessionManager.getAgentSession(entry.path) : undefined;
    await agentSession?.abort().catch(() => { /* best-effort runtime fencing */ });
  }

  function isSyntheticTerminalEvent(event: NormalizedEvent): boolean {
    return event.type === 'agent_end'
      && event.data !== null
      && typeof event.data === 'object'
      && !Array.isArray(event.data)
      && (event.data as Record<string, unknown>).synthetic === true;
  }

  function queuedUserMessageMatches(event: unknown, expected: string): boolean {
    if (!event || typeof event !== 'object') return false;
    const candidate = event as {
      type?: unknown;
      data?: { message?: { role?: unknown; content?: unknown } };
    };
    const message = candidate.data?.message;
    if (candidate.type !== 'message_start' || message?.role !== 'user') return false;
    const content = message.content;
    const text = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((part) => part && typeof part === 'object' && 'text' in part && typeof part.text === 'string' ? part.text : '').join('')
        : '';
    return text === expected;
  }

  function removeQueuedPiRun(sessionId: string, runId: string): void {
    const queue = queuedPiRuns.get(sessionId) ?? [];
    const removed = queue.find((item) => item.runId === runId);
    const remaining = queue.filter((item) => item.runId !== runId);
    if (remaining.length > 0) {
      queuedPiRuns.set(sessionId, remaining);
      return;
    }
    queuedPiRuns.delete(sessionId);
    queuedPiLastFollowUp.delete(sessionId);
    stopFollowUpSettleSweep(sessionId);
    const observer = queuedPiObservers.get(sessionId);
    if (observer) {
      if (removed) multiSessionManager.removeApiObserver(removed.sessionPath, observer);
      queuedPiObservers.delete(sessionId);
    }
    // H2s (criterion 3): do not wipe chain depth or event chain while events
    // are still owed on the chain — otherwise a follow-up accepted in this
    // window under-counts depth when the old chain's finally decrements it.
    if ((queuedPiChainDepth.get(sessionId) ?? 0) === 0) {
      queuedPiChainDepth.delete(sessionId);
      queuedPiEventChains.delete(sessionId);
    }
  }

  /** I2 (contract 1.58.1): terminalise queued Pi follow-up receipts the
   * runtime can no longer deliver. A correlation is DROPPED when
   *  - it was armed (its queue entry was removed from an SDK queue_update
   *    snapshot) but no matching user message_start ever arrived before the
   *    loop ended — the SDK consumed or transformed the entry without
   *    delivering our text; or
   *  - it is unarmed but the SDK queue snapshot no longer holds its message
   *    (cleared/consumed without a queue_update we could attribute), or the
   *    loaded agent itself is gone (idle unload: its queue died with it).
   * Dropped receipts end `failed`/`NEVER_STARTED`: nothing ran under them,
   * the message will never be delivered, and the caller should re-dispatch.
   * Undelivered receipts whose message is still in the SDK queue stay
   * `queued` — the SDK's abort path keeps the queue (the loop's early return
   * skips the drain), so a later loop can still deliver them honestly.
   * The settle sweep re-runs this periodically once undelivered receipts
   * remain after a settle, catching drops that happen with no further event
   * (for example the idle unload). */
  async function reconcileDroppedPiFollowUps(sessionId: string): Promise<void> {
    const queue = queuedPiRuns.get(sessionId);
    const undelivered = queue?.filter((item) => !item.delivered) ?? [];
    if (undelivered.length === 0) return;
    // Correction 01 (race review): never decide a drop while this session's
    // event chain still has unprocessed events — the live SDK state can be
    // AHEAD of the chain under load (the chain lags on receipt IO), and a
    // mid-lag tick would read post-drain truth (idle, mirror spliced) before
    // the chain has correlated the delivery.
    if ((queuedPiChainDepth.get(sessionId) ?? 0) > 0) {
      armFollowUpSettleSweep(sessionId);
      return;
    }
    const agent = multiSessionManager.getAgentSession(undelivered[0].sessionPath);
    // Correction 01 (race review): defer while the runtime may still be
    // draining this follow-up. The manager is keyed by session PATH, not the
    // Internal API session id — the status lookup MUST use the correlation's
    // sessionPath (an id lookup always misses and left the guard dead). The
    // SDK's own streaming truth is read as well, so a lagging manager status
    // cannot open the drop window while a real loop is mid-drain.
    const statusInfo = multiSessionManager.getSessionStatus?.(undelivered[0].sessionPath);
    let sdkStreaming = false;
    try {
      sdkStreaming = (agent as { isStreaming?: unknown } | undefined)?.isStreaming === true;
    } catch {
      /* a throwing getter is not streaming evidence */
    }
    if (statusInfo?.status === 'busy' || statusInfo?.status === 'streaming'
      || statusInfo?.sdkStreaming === true || statusInfo?.compacting === true
      || sdkStreaming) {
      armFollowUpSettleSweep(sessionId);
      return;
    }
    // The loaded agent (and its queue) is gone: the message can never be
    // delivered by this process again.
    const sdkQueue: readonly string[] = agent
      ? [...(agent.getFollowUpMessages?.() ?? [])]
      : [];
    for (const item of undelivered) {
      if (!agent) {
        await terminaliseDroppedFollowUp(sessionId, item.runId);
        continue;
      }
      const stillDeliverable = item.awaitingMessageStart
        ? false // armed: the SDK already removed the entry; only the matching
                // message_start could have delivered it, and it never came
        : sdkQueue.includes(item.message);
      if (!stillDeliverable) await terminaliseDroppedFollowUp(sessionId, item.runId);
    }
    if ((queuedPiRuns.get(sessionId) ?? []).some((item) => !item.delivered)) {
      armFollowUpSettleSweep(sessionId);
    }
  }

  async function terminaliseDroppedFollowUp(sessionId: string, runId: string): Promise<void> {
    await runReceipts.finish(runId, {
      status: 'failed',
      errorCode: ErrorCode.NEVER_STARTED,
      stallReason: 'no_activity',
    }).catch((error) => {
      logger.warn(`failed to terminalise dropped queued follow-up ${runId}: ${error instanceof Error ? error.message : String(error)}`);
    });
    removeQueuedPiRun(sessionId, runId);
  }

  /** Per-session settle sweeps for undelivered queued follow-ups. */
  const queuedPiSettleSweeps = new Map<string, NodeJS.Timeout>();

  function armFollowUpSettleSweep(sessionId: string): void {
    if (queuedPiSettleSweeps.has(sessionId)) return;
    const timer = setInterval(() => {
      void reconcileDroppedPiFollowUps(sessionId).catch(() => { /* best-effort; retried next tick */ });
      const remaining = (queuedPiRuns.get(sessionId) ?? []).filter((item) => !item.delivered);
      if (remaining.length === 0) stopFollowUpSettleSweep(sessionId);
    }, followUpSettleSweepIntervalMs);
    timer.unref?.();
    queuedPiSettleSweeps.set(sessionId, timer);
  }

  function stopFollowUpSettleSweep(sessionId: string): void {
    const timer = queuedPiSettleSweeps.get(sessionId);
    if (timer) {
      clearInterval(timer);
      queuedPiSettleSweeps.delete(sessionId);
    }
  }

  /** Register the per-session queued-run correlation cleanup with the disposal
   * registry (once per session) so handleDeleteSession/shutdown drop the queue,
   * observer, follow-up snapshot, and direct-dispatch tokens in one place. */
  function ensureQueuedRunDisposal(sessionId: string): void {
    if (queuedRunDisposalRegistered.has(sessionId)) return;
    queuedRunDisposalRegistered.add(sessionId);
    disposal.register(sessionId, 'pi-queued-run-correlation', () => {
      const obs = queuedPiObservers.get(sessionId);
      const queue = queuedPiRuns.get(sessionId);
      if (obs && queue) {
        for (const item of queue) multiSessionManager.removeApiObserver(item.sessionPath, obs);
      }
      queuedPiRuns.delete(sessionId);
      queuedPiObservers.delete(sessionId);
      queuedPiEventChains.delete(sessionId);
      queuedPiLastFollowUp.delete(sessionId);
      queuedPiChainDepth.delete(sessionId);
      stopFollowUpSettleSweep(sessionId);
      activeDirectDispatchTokens.delete(sessionId);
      nextDirectDispatchToken.delete(sessionId);
    });
  }

  function ensureQueuedPiObserver(sessionId: string, sessionPath: string): void {
    if (queuedPiObservers.has(sessionId)) return;
    const observer = (event: unknown) => {
      // Correction 01: count this event as pending from hand-off (synchronous)
      // until its chained processing finishes, so the drop reconcile can tell
      // "the SDK settled" from "the chain merely lags behind the SDK".
      queuedPiChainDepth.set(sessionId, (queuedPiChainDepth.get(sessionId) ?? 0) + 1);
      const previous = queuedPiEventChains.get(sessionId) ?? Promise.resolve();
      const next = previous.then(async () => {
        try {
        const queue = queuedPiRuns.get(sessionId);
        if (!queue?.length) return;
        const normalized = event as NormalizedEvent;
        if (normalized.type === 'queue_update') {
          const data = normalized.data as { followUp?: unknown } | undefined;
          if (Array.isArray(data?.followUp) && data.followUp.every((item) => typeof item === 'string')) {
            const current = data.followUp as string[];
            const previous = queuedPiLastFollowUp.get(sessionId) ?? current;
            const removedIndexes: number[] = [];
            // SDK queue additions append and emit their own queue_update. Only
            // a shorter ordered snapshot can prove removal; treating growth or
            // substitution as removal would arm a receipt before delivery.
            if (current.length < previous.length) {
              let currentIndex = current.length - 1;
              for (let previousIndex = previous.length - 1; previousIndex >= 0; previousIndex -= 1) {
                if (currentIndex >= 0 && previous[previousIndex] === current[currentIndex]) {
                  currentIndex -= 1;
                } else {
                  removedIndexes.unshift(previousIndex);
                }
              }
            }
            for (const removedIndex of removedIndexes) {
              for (const pending of queue.filter((item) => !item.delivered && item.queueIndex !== undefined)) {
                if (pending.queueIndex === removedIndex) pending.awaitingMessageStart = true;
                else if ((pending.queueIndex as number) > removedIndex) pending.queueIndex = (pending.queueIndex as number) - 1;
              }
            }
            queuedPiLastFollowUp.set(sessionId, [...current]);
          }
        }
        // I2 (contract 1.58.1): Pi drains queued follow-ups inside ONE agent
        // loop and closes the whole drain with a single `agent_end`
        // (pi-agent-core agent-loop: at the would-stop point the loop pulls
        // getFollowUpMessages and continues the same loop). Correlation is a
        // stack: the most recently delivered follow-up owns the events — each
        // follow-up's receipt observes its own user message and the assistant
        // text up to the NEXT follow-up's user message (or the loop's end).
        // An earlier delivered correlation must not swallow a later sibling's
        // message_start: the armed-sibling match below runs first, and the
        // single agent_end settles the whole delivered stack.
        const pending = queue.find((item) => !item.delivered);
        if (pending?.awaitingMessageStart && queuedUserMessageMatches(normalized, pending.message)) {
          pending.delivered = true;
          await runReceipts.markStarted(pending.runId);
          await runReceipts.observeEvent(pending.runId, normalized);
          return;
        }

        const delivered = queue.filter((item) => item.delivered);
        const top = delivered[delivered.length - 1];
        if (normalized.type === 'agent_end' && !isSyntheticTerminalEvent(normalized)) {
          for (const item of delivered) {
            await runReceipts.observeEvent(item.runId, normalized);
            await runReceipts.finish(item.runId, { status: 'completed' });
            removeQueuedPiRun(sessionId, item.runId);
          }
          await reconcileDroppedPiFollowUps(sessionId);
          return;
        }
        if (top) {
          await runReceipts.observeEvent(top.runId, normalized);
        }
        // Correction 01 (race review): a SYNTHETIC terminal event never
        // completes a delivered run (its cessation basis stays synthetic), but
        // the undelivered set may now be undeliverable (the loop died): run the
        // drop reconcile on every agent_end, not only non-synthetic ones.
        if (normalized.type === 'agent_end') {
          await reconcileDroppedPiFollowUps(sessionId);
        }
        } finally {
          const currentDepth = queuedPiChainDepth.get(sessionId) ?? 0;
          const nextDepth = Math.max(0, currentDepth - 1);
          if (nextDepth === 0) {
            queuedPiChainDepth.delete(sessionId);
            if (!queuedPiRuns.has(sessionId)) {
              queuedPiEventChains.delete(sessionId);
            }
          } else {
            queuedPiChainDepth.set(sessionId, nextDepth);
          }
        }
      }).catch((error) => {
        logger.warn(`Failed to correlate queued Pi follow-up for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
      });
      queuedPiEventChains.set(sessionId, next);
    };
    queuedPiObservers.set(sessionId, observer);
    multiSessionManager.addApiObserver(sessionPath, observer);
  }

  async function queuePiFollowUp(sessionId: string, message: string, runId: string): Promise<void> {
    const entry = await getNonCommandCodeRegistryEntry(sessionId);
    if (!entry || entry.sdkType !== 'pi') throw new Error(`Pi session not found: ${sessionId}`);
    await multiSessionManager.subscribeClient(internalClientId, entry.path);
    const correlation: QueuedPiRunCorrelation = {
      runId,
      message,
      delivered: false,
      awaitingMessageStart: false,
      sessionPath: entry.path,
    };
    const releaseModelLock = await acquirePiModelLock(sessionId);
    let modelLockOwnedByRun = false;
    try {
      const agentSession = multiSessionManager.getAgentSession(entry.path);
      if (!agentSession) throw new Error(`Pi session not loaded: ${sessionId}`);
      assertResolvedPiModelAllowed(
        agentSession.model ? `${agentSession.model.provider}/${agentSession.model.id}` : entry.model,
        blockedPiProviders,
      );
      attachPiObserverIfNeeded(entry.path);
      const queue = queuedPiRuns.get(sessionId) ?? [];
      queue.push(correlation);
      queuedPiRuns.set(sessionId, queue);
      ensureQueuedRunDisposal(sessionId);
      ensureQueuedPiObserver(sessionId, entry.path);
      // Correction 01 (race review): the settle sweep is armed at ACCEPT, not
      // only from a reconcile after a non-synthetic agent_end — a loop that
      // dies to a synthetic api_error_grace agent_end (or a session never
      // prompted again) still needs the sweep to notice an idle unload; and
      // queuePiFollowUp's waitForTerminal (which releases the model read
      // lease) must always have a terminalisation path available.
      armFollowUpSettleSweep(sessionId);
      await agentSession.followUp(message);
      const followUpQueue = agentSession.getFollowUpMessages();
      const queueIndex = followUpQueue.length - 1;
      const queuedMessage = followUpQueue[queueIndex];
      if (queueIndex < 0 || typeof queuedMessage !== 'string') {
        throw new Error(`Pi SDK did not expose the accepted follow-up queue entry for run ${runId}`);
      }
      correlation.message = queuedMessage;
      correlation.queueIndex = queueIndex;
      queuedPiLastFollowUp.set(sessionId, [...followUpQueue]);
      modelLockOwnedByRun = true;
      void runReceipts.waitForTerminal(runId).then(() => {
        removeQueuedPiRun(sessionId, runId);
        releaseModelLock();
      }).catch(() => {
        removeQueuedPiRun(sessionId, runId);
        releaseModelLock();
      });
    } catch (error) {
      removeQueuedPiRun(sessionId, runId);
      throw error;
    } finally {
      if (!modelLockOwnedByRun) releaseModelLock();
      await multiSessionManager.unsubscribeClient(internalClientId, entry.path);
    }
  }

  async function executePrompt(
    sessionId: string,
    runtime: SessionRuntime,
    message: string,
    mode: PromptMode,
    onEvent: (event: NormalizedEvent) => void,
    onComplete: (error?: Error, cessationBasis?: 'documented_handler_return') => void,
    turnToken?: number,
    runId?: string,
    registerCleanup?: (cleanup: () => void) => void,
    isExecutionCancelled?: () => boolean,
  ): Promise<void> {
    // Wrap onEvent so every event also flows into the broker. This lets
    // long-lived subscribers (e.g. GET /sessions/:id/events) observe the
    // turn regardless of which client started it. Claude's API observer path
    // can see the same event object again for a joined steer, so publish only
    // once while still forwarding the event to each request receipt/caller.
    const broadcast = (event: NormalizedEvent) => {
      publishBrokerEventOnce(sessionId, event);
      try { onEvent(event); } catch { /* non-fatal */ }
    };

    switch (runtime) {
      case 'commandcode': {
        if (!commandCodeService) throw new Error('Command Code service is not configured');
        return new Promise<void>((resolve) => {
          const wrappedComplete = (error?: Error) => {
            onComplete(error);
            resolve();
          };
          commandCodeService.sendPrompt(sessionId, message, broadcast, wrappedComplete, runId).catch((error) => {
            onComplete(error instanceof Error ? error : new Error(String(error)));
            resolve();
          });
        });
      }

      case 'claude': {
        // Contract 1.46.0 defence in depth: every Internal API entry point
        // checks the policy before dispatch; this is the last gate before the
        // runtime, so nothing that reaches here can run a non-SDK backend.
        const claudeEntry = await sessionRegistry.get(sessionId);
        const claudeBackend = claudeEntry ? claudeService.executionBackend(claudeEntry) : 'direct';
        if (claudeBackend !== 'sdk-subscription') throw new ClaudeBackendNotAllowedError(claudeBackend);
        // Contract 1.29.0: a steer joins the CURRENT running turn via the SDK
        // streaming-input channel. The receipt completes when the joined run
        // emits its next agent_end (mirrors the Pi endObserver pattern); if
        // the run stopped being steerable before delivery, the dispatch fails
        // and the receipt records the failure.
        if (mode === 'steer') {
          const observers: Array<(event: NormalizedEvent) => void> = [];
          const detachObservers = (): void => {
            for (const observer of observers) claudeService.removeApiObserver(sessionId, observer);
            observers.length = 0;
          };
          let resolveTurnBoundary!: () => void;
          const turnBoundary = new Promise<void>((resolve) => { resolveTurnBoundary = resolve; });
          // Forward the joined run's remaining events to this steer's caller,
          // mirroring the Pi steer path. The primary API callback may already
          // have published the same object, so only publish the broker copy once.
          const eventObserver = (event: NormalizedEvent): void => {
            try {
              publishBrokerEventOnce(sessionId, event);
              onEvent(event);
            } catch { /* non-fatal */ }
          };
          const endObserver = (event: NormalizedEvent): void => {
            if (event.type !== 'agent_end') return;
            detachObservers();
            onComplete();
            resolveTurnBoundary();
          };
          observers.push(eventObserver, endObserver);
          for (const observer of observers) claudeService.addApiObserver(sessionId, observer);
          registerCleanup?.(() => {
            detachObservers();
            resolveTurnBoundary();
          });
          if (isExecutionCancelled?.()) {
            detachObservers();
            resolveTurnBoundary();
            return;
          }
          let steered = false;
          try {
            steered = await withControlLane(() => (
              isExecutionCancelled?.() ? false : claudeService.steer(sessionId, message)
            ));
          } catch (err) {
            detachObservers();
            throw err;
          }
          if (isExecutionCancelled?.()) {
            detachObservers();
            resolveTurnBoundary();
            return;
          }
          if (!steered) {
            detachObservers();
            throw new Error(`Claude session is not running a steerable turn: ${sessionId}`);
          }
          // The receipt must not complete until the JOINED run ends: stay in
          // this case until the endObserver observes the turn's agent_end
          // (mirrors the Pi turnBoundary). Returning early would trip the
          // executePromptWithReceipt fallback and terminalise the receipt
          // while the steered turn is still running.
          await turnBoundary;
          return;
        }
        return new Promise<void>((resolve) => {
          const wrappedComplete = (error?: Error) => {
            onComplete(error);
            resolve();
          };
          claudeService.sendPrompt(sessionId, message, broadcast, wrappedComplete).catch((err) => {
            onComplete(err instanceof Error ? err : new Error(String(err)));
            resolve();
          });
        });
      }

      case 'opencode': {
        return new Promise<void>((resolve) => {
          const wrappedComplete = (error?: Error) => {
            onComplete(error);
            resolve();
          };
          opencodeService.sendPrompt(sessionId, message, broadcast, wrappedComplete).catch((err) => {
            onComplete(err instanceof Error ? err : new Error(String(err)));
            resolve();
          });
        });
      }

      case 'antigravity': {
        return new Promise<void>((resolve) => {
          const wrappedComplete = (error?: Error) => {
            onComplete(error);
            resolve();
          };
          if (mode === 'follow_up') {
            // Queue write-through: agy buffers the mid-turn stdin write and
            // runs it as the next turn. A false return is a lost race with
            // turn completion — surface it as a failed run, not a hang.
            antigravityService.followUp(sessionId, message, broadcast, wrappedComplete)
              .then((queued: boolean) => {
                if (!queued) wrappedComplete(new Error('session is no longer running a turn; resend as a plain prompt'));
              })
              .catch((err: unknown) => {
                wrappedComplete(err instanceof Error ? err : new Error(String(err)));
              });
            return;
          }
          antigravityService.sendPrompt(sessionId, message, broadcast, wrappedComplete).catch((err) => {
            onComplete(err instanceof Error ? err : new Error(String(err)));
            resolve();
          });
        });
      }

      case 'devin': {
        if (!devinService) throw new Error('Devin service is not configured');
        // Contract 1.68.0: record the model actually served BEFORE the dispatch
        // (a fast runtime turn could otherwise terminalise the receipt first
        // and turn the patch into a no-op). Closure N1 keeps the registry equal
        // to the applied model, so the read is the run's served model. Best-
        // effort: a failed receipt patch never blocks the run.
        try {
          if (runId) {
            const servedModel: string | undefined = await devinService.getServedModel(sessionId);
            await runReceipts.recordServedModel(runId, servedModel, false);
          }
        } catch { /* receipt truth is best-effort; the run continues */ }
        return new Promise<void>((resolve) => {
          const wrappedComplete = (error?: Error) => {
            onComplete(error);
            resolve();
          };
          if (mode === 'follow_up') {
            // FIFO server-side queue drained between turns (brief design
            // point 7). A false return is a lost race with turn completion.
            //
            // Lane A (W1): the run receipt id travels as the item id so a
            // targeted cancellation and the delivery evidence refer to the SAME
            // identity, and the dequeue barrier persists `started` before the
            // prompt reaches the runtime. A failed barrier rejects, so the
            // service does not execute the message.
            devinService.followUp(sessionId, message, broadcast, wrappedComplete, {
              ...(runId ? { itemId: runId } : {}),
              ...(runId
                ? {
                    onDispatched: async () => {
                      // Correction 05 §2 (parent probe): `markStarted` returns an
                      // already-terminal receipt UNCHANGED. Ignoring that return
                      // let a cancelled or expired item — already shifted out of
                      // the queue — resolve the barrier and then EXECUTE after
                      // the decision was made.
                      //
                      // The barrier must positively verify what it stamped. A
                      // terminal or missing receipt means the run has already
                      // been decided, so it rejects and the service performs no
                      // runtime side effect for this item.
                      const stamped = await runReceipts.markStarted(runId);
                      if (!stamped || stamped.status !== 'started') {
                        throw new DevinDispatchStampError(
                          runId,
                          new Error(
                            stamped
                              ? `receipt is already ${stamped.status}, not started`
                              : 'receipt no longer exists',
                          ),
                        );
                      }
                    },
                  }
                : {}),
            })
              .then((queued: boolean) => {
                if (!queued) wrappedComplete(new DevinFollowUpRaceError());
              })
              .catch((err: unknown) => {
                wrappedComplete(err instanceof Error ? err : new Error(String(err)));
              });
            return;
          }
          devinService.sendPrompt(sessionId, message, broadcast, wrappedComplete).catch((err) => {
            onComplete(err instanceof Error ? err : new Error(String(err)));
            resolve();
          });
        });
      }

      case 'pi':
      default: {
        const entry = await getNonCommandCodeRegistryEntry(sessionId);
        if (!entry) {
          throw new Error(`Pi session not found: ${sessionId}`);
        }
        const sessionPath = entry.path;
        await multiSessionManager.subscribeClient(internalClientId, sessionPath);
        await pinExpiry?.reapplyForSession(sessionId);
        // Contract 1.33.0: re-apply the stored binding BEFORE taking the shared
        // model lock. The re-bind uses piService.setModel, which takes the
        // exclusive model-change lock — calling it inside withPiModelLock's
        // shared lease would self-deadlock the reader-writer pair (live-
        // validated against a real rehydration during this contract's batch).
        const preLockSession = multiSessionManager.getAgentSession(sessionPath);
        if (!preLockSession) {
          throw new Error(`Pi session not loaded: ${sessionId}`);
        }
        const preLockBinding = await ensurePiModelBinding(sessionId, entry, preLockSession);
        try {
        await withPiModelLock(sessionId, async () => {
        if (isExecutionCancelled?.()) return;
        const agentSession = multiSessionManager.getAgentSession(sessionPath);
        if (!agentSession) {
          throw new Error(`Pi session not loaded: ${sessionId}`);
        }

        // Served model truth under the shared lease: the post-bind live value
        // (a concurrent control set_model would be an explicit change, not
        // silent drift).
        const binding = {
          ...preLockBinding,
          servedModel: agentSession.model
            ? `${agentSession.model.provider}/${agentSession.model.id}`
            : preLockBinding.servedModel,
        };

        assertResolvedPiModelAllowed(
          agentSession.model ? `${agentSession.model.provider}/${agentSession.model.id}` : entry.model,
          blockedPiProviders,
        );

        // Attach a long-lived observer so broker subscribers receive events
        // even if a future prompt is started by another client.
        attachPiObserverIfNeeded(sessionPath);

        // Per-prompt observer that forwards events to this prompt's caller.
        // (The persistent observer only feeds the broker.) Also records the
        // turn-window facts the PROMPT_NOT_EXECUTED fail-fast reads.
        let sawAgentStart = false;
        let sawCompaction = false;
        let budgetBreach: PiToolArgsBudgetExceededError | PiRunBudgetExceededError | undefined;
        const eventObserver = (event: unknown) => {
          const normalized = event as NormalizedEvent;
          if (normalized?.type === 'agent_start') sawAgentStart = true;
          if (normalized?.type === 'session_compaction') sawCompaction = true;
          // Contract 1.48.0 (B3a): the streaming tool-argument budget aborts
          // the turn upstream via the public API. The run still ends with a
          // REAL agent_end (stopReason "aborted"), which would otherwise
          // complete this receipt as `completed` and mask the breach — the
          // synthetic budget event turns the completion into a loud
          // RUN_BUDGET_EXCEEDED failure.
          if (normalized?.type === TOOL_ARGS_BUDGET_EXCEEDED_EVENT && !budgetBreach) {
            const data = (normalized.data ?? {}) as { scope?: 'call' | 'turn'; capChars?: number; observedChars?: number };
            budgetBreach = new PiToolArgsBudgetExceededError(
              data.scope ?? 'turn',
              data.capChars ?? 0,
              data.observedChars ?? 0,
            );
          }
          // Contract 1.50.0 (B3b): a per-run output-token or streamed-byte
          // budget breach turns the completion into the same loud
          // RUN_BUDGET_EXCEEDED failure; data.budget names which tripped.
          if (normalized?.type === RUN_BUDGET_EXCEEDED_EVENT && !budgetBreach) {
            const data = (normalized.data ?? {}) as { budget?: 'output_tokens' | 'streamed_bytes'; cap?: number; observed?: number };
            budgetBreach = new PiRunBudgetExceededError(
              data.budget ?? 'streamed_bytes',
              data.cap ?? 0,
              data.observed ?? 0,
            );
          }
          try { onEvent(normalized); } catch { /* non-fatal */ }
        };
        multiSessionManager.addApiObserver(sessionPath, eventObserver);

        let ended = false;
        let resolveTurnBoundary!: () => void;
        const turnBoundary = new Promise<void>((resolve) => { resolveTurnBoundary = resolve; });
        const endObserver = (event: unknown) => {
          const normalized = event as NormalizedEvent;
          const ownsTurn = turnToken === undefined || activeDirectDispatchTokens.get(sessionId) === turnToken;
          if (normalized.type === 'agent_end' && !isSyntheticTerminalEvent(normalized) && ownsTurn && !ended) {
            ended = true;
            detachTurnObservers();
            onComplete(budgetBreach);
            resolveTurnBoundary();
          }
        };
        const detachTurnObservers = (): void => {
          multiSessionManager.removeApiObserver(sessionPath, endObserver);
          multiSessionManager.removeApiObserver(sessionPath, eventObserver);
        };
        multiSessionManager.addApiObserver(sessionPath, endObserver);
        registerCleanup?.(() => {
          ended = true;
          detachTurnObservers();
          resolveTurnBoundary();
        });

        // Announce + record the re-bind only once observers are attached so
        // broker subscribers and the caller both see it.
        if (binding.rebound) {
          const reboundEvent: NormalizedEvent = {
            type: SSE_EVENT_TYPES.MODEL_REBOUND,
            sessionId,
            timestamp: Date.now(),
            data: {
              intended: entry.model,
              served: binding.servedModel,
              ...(binding.thinkingLevel ? { thinkingLevel: binding.thinkingLevel } : {}),
            },
          };
          try { broker.publish(sessionPath, reboundEvent); } catch { /* non-fatal */ }
          try { onEvent(reboundEvent); } catch { /* non-fatal */ }
        }
        if (runId) {
          void runReceipts.recordServedModel(runId, binding.servedModel, binding.rebound)
            .catch(() => { /* receipt truth is best-effort; the run continues */ });
        }

        // Contract 1.45.0 Phase 1: arm the M3 turn-start waiter BEFORE the
        // dispatch so no agent_start can slip past unobserved. Optional call:
        // managers without the observer fall back to the per-prompt event
        // observer below.
        const turnStartObserver = multiSessionManager.observeTurnStart?.(sessionPath);
        const turnStartPromise = turnStartObserver?.started ?? null;

        try {
          if (mode === 'follow_up') {
            await agentSession.followUp(message);
          } else if (mode === 'steer') {
            if (isExecutionCancelled?.()) return;
            await withControlLane(() => isExecutionCancelled?.() ? undefined : agentSession.steer(message));
            if (isExecutionCancelled?.()) return;
          } else {
            await agentSession.prompt(message);
          }
          // Pi extension slash commands are handled synchronously by prompt()
          // and do not emit an agent_end turn event. Their handler return is a
          // documented command boundary, unlike an ordinary LLM prompt return.
          // Contract 1.45.0 Phase 2: a registered goal-control inspection
          // verifies, at the command boundary, that the requested transition
          // really happened (the extension persists synchronously before the
          // command returns). A not-applied transition fails the receipt
          // instead of claiming success.
          if (!ended && mode === 'prompt' && /^\s*\//.test(message)) {
            const inspection = piGoalCompletionInspections.get(sessionId);
            if (inspection) {
              piGoalCompletionInspections.delete(sessionId);
              const after = await readProjectPiGoalState(sessionPath);
              const evaluation: GoalTransitionOutcome = evaluatePiGoalActionTransition({
                action: inspection.action,
                requestedObjective: inspection.requestedObjective,
                before: inspection.before,
                after,
              });
              inspection.outcome = { evaluation, after };
              if (evaluation.failure) {
                const warnings = multiSessionManager.getExtensionUiNotifications?.(sessionPath, Date.now() - 60_000) ?? [];
                ended = true;
                detachTurnObservers();
                onComplete(new GoalActionNotAppliedError(inspection.action, evaluation.reason ?? 'not_applied', after, warnings));
                resolveTurnBoundary();
              }
            }
          }
          if (!ended && mode === 'prompt' && /^\s*\//.test(message)) {
            ended = true;
            detachTurnObservers();
            onComplete(undefined, 'documented_handler_return');
            resolveTurnBoundary();
          } else if (!ended && mode === 'prompt') {
            // Contract 1.45.0 Phase 1 — PROMPT_NOT_EXECUTED fail-fast (mode
            // 'prompt' only; idle steer queues by design and steer/follow_up
            // join or queue a live turn, per 2cd7a411): once prompt() resolves,
            // a turn that never started means the input was swallowed. The
            // compaction exemption (eb4d3463) is preserved: any observed
            // compaction event keeps the run waiting for the resumed turn.
            const startedBeforeGrace = turnStartPromise
              ? await Promise.race([
                  turnStartPromise.then(() => true),
                  delay(promptExecutionGraceMs()).then(() => false),
                ])
              : await delay(promptExecutionGraceMs()).then(() => sawAgentStart);
            const liveSession = multiSessionManager.getAgentSession(sessionPath);
            const streamingNow = liveSession?.isStreaming === true || agentSession.isStreaming === true;
            if (!startedBeforeGrace && !sawAgentStart && !sawCompaction && !streamingNow && !ended) {
              ended = true;
              detachTurnObservers();
              turnStartObserver?.cancel();
              const windowStart = Date.now() - promptExecutionGraceMs() * 4;
              const extensionWarnings = multiSessionManager.getExtensionUiNotifications?.(sessionPath, windowStart) ?? [];
              onComplete(new PromptNotExecutedError(extensionWarnings.length > 0 ? extensionWarnings.join(' | ') : undefined));
              resolveTurnBoundary();
            }
          }
        } catch (err) {
          detachTurnObservers();
          if (!ended) {
            ended = true;
            onComplete(err instanceof Error ? err : new Error(String(err)));
            resolveTurnBoundary();
          }
        }
        // Pi's prompt promise can resolve at an auto-compaction boundary while
        // the same AgentSession resumes asynchronously. The normalized
        // agent_end event—not prompt() return—is the true terminal turn signal.
        await turnBoundary;
        turnStartObserver?.cancel();
        });
        } finally {
          multiSessionManager.unsubscribeClient(internalClientId, sessionPath);
        }
        break;
      }
    }
  }

  // ─── New orchestration endpoints ─────────────────────────────────────────

  async function handleSessionEvents(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
    query: URLSearchParams = new URLSearchParams(),
  ): Promise<void> {
    const commandCodeEntry = await commandCodeService?.findSession(sessionId);
    const entry = commandCodeEntry ? undefined : await getNonCommandCodeRegistryEntry(sessionId);
    if (!entry && !commandCodeEntry) {
      sendJson(res, 404, enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, 'Session not found'));
      return;
    }

    // Broker key resolution (contract 1.24.0): every publisher keys Pi events
    // under the registry entry's path (the long-lived observer attached by
    // attachPiObserverIfNeeded publishes with sessionPath), while Claude,
    // OpenCode, Antigravity and Command Code publish under their session id.
    // Subscribing/reading under the same key the publishers use is what makes
    // both the stream and snapshot mode actually see Pi events.
    const brokerSessionId = commandCodeEntry?.sessionId
      ?? (entry?.sdkType === 'pi' && entry.path ? entry.path : sessionId);

    // Bounded snapshot mode (contract 1.24.0): a plain request/response read of
    // the broker's replay buffer. The default mode below is an unbounded SSE
    // subscription that only ends when the client disconnects — correct for a
    // browser EventSource, but indistinguishable from a hang for any client
    // that waits for the body (CLI, script, agent tool call). Clients that
    // want "what has happened so far" without holding a stream use this.
    if (query.get('mode') === 'snapshot') {
      // For Pi sessions, make sure the long-lived broker observer is attached
      // before reading, mirroring the default stream path.
      if (entry?.sdkType === 'pi') {
        attachPiObserverIfNeeded(entry.path);
      }
      const events = broker.getRecentEvents(brokerSessionId);
      const replayStatus = broker.getReplayStatus(brokerSessionId);
      sendJson(res, 200, {
        sessionId: brokerSessionId,
        mode: 'snapshot',
        count: events.length,
        events,
        ...(replayStatus.incomplete ? { replayStatus: { incomplete: true as const, evictedEvents: replayStatus.evictedEvents } } : {}),
      } satisfies SessionEventsSnapshotResponse);
      return;
    }

    // Optional bounded stream (contract 1.24.0): `?timeout=<ms>` closes the
    // stream server-side after the bound with a terminal event naming the
    // reason. Clamped exactly like /wait. A request with no timeout keeps the
    // historical unbounded behaviour byte-for-byte.
    let boundedTimeoutMs: number | undefined;
    if (query.has('timeout')) {
      boundedTimeoutMs = Math.min(Math.max(parseInt(query.get('timeout') || '60000', 10), 0), 300000);
    }

    // For Pi sessions, eagerly attach the long-lived broker observer so
    // events emitted by any future prompt reach this subscriber.
    if (entry?.sdkType === 'pi') {
      attachPiObserverIfNeeded(entry.path);
    }

    const sse = createSSEStream(res);

    const unsub = broker.subscribe(brokerSessionId, (event) => {
      sse.write(event.type, event);
    }, true, 'sse');

    // Own the live SSE stream + its heartbeat timer in the disposal registry.
    // broker.clear() drops broker subscribers but CANNOT close this HTTP
    // response (the broker holds no req/res), so without this handle a deleted
    // session would leave an open SSE connection + 15s heartbeat until the
    // client disconnects. On delete, disposal closes the stream cleanly.
    const unregisterDispose = disposal.register(brokerSessionId, 'sse-events-stream', () => {
      unsub();
      try { sse.complete({ reason: 'session_deleted' }); } catch { /* already closed */ }
    });

    // Keep this handler alive until the client disconnects. Without this,
    // Node may consider the GET request "complete" (it has no body) and
    // garbage-collect the response, closing the SSE stream prematurely.
    // Awaiting the close promise guarantees the response object survives
    // for the lifetime of the subscription.
    await new Promise<void>((resolve) => {
      let settled = false;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
        unsub();
        unregisterDispose(); // normal client disconnect removes the handle (no stale handle)
        resolve();
      };
      if (boundedTimeoutMs !== undefined) {
        timeoutTimer = setTimeout(() => {
          try {
            sse.complete({ reason: 'timeout' });
          } catch { /* already closed */ }
          cleanup();
        }, boundedTimeoutMs);
        if (timeoutTimer.unref) timeoutTimer.unref();
      }
      sse.res.on('close', cleanup);
      sse.res.on('error', cleanup);
      req.on('aborted', cleanup);
      req.on('error', cleanup);
    });
  }

  async function handleSessionWait(
    _req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
    query: URLSearchParams,
  ): Promise<void> {
    const commandCodeEntry = await commandCodeService?.findSession(sessionId);
    if (commandCodeEntry) {
      const timeoutMs = Math.min(Math.max(parseInt(query.get('timeout') || '60000', 10), 0), 300000);
      const start = Date.now();
      const pollCommandCode = (): void => {
        const status: WaitResponse['status'] = commandCodeService!.isRunning(commandCodeEntry.sessionId) ? 'running' : 'idle';
        const elapsed = Date.now() - start;
        if (status === (query.get('status') || 'idle') || elapsed >= timeoutMs) {
          sendJson(res, 200, { sessionId: commandCodeEntry.sessionId, status: status === (query.get('status') || 'idle') ? status : 'timeout', waitedMs: elapsed } satisfies WaitResponse);
          return;
        }
        setTimeout(pollCommandCode, Math.min(500, timeoutMs - elapsed));
      };
      pollCommandCode();
      return;
    }
    const entry = await getNonCommandCodeRegistryEntry(sessionId);
    if (!entry) {
      sendJson(res, 404, enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, 'Session not found'));
      return;
    }

    const targetStatus = (query.get('status') || 'idle') as WaitResponse['status'];
    const timeoutMs = Math.min(Math.max(parseInt(query.get('timeout') || '60000', 10), 0), 300000);
    const start = Date.now();

    const checkStatus = (): WaitResponse['status'] => {
      switch (entry.sdkType) {
        case 'claude':
          return claudeService.isRunning(sessionId) ? 'running' : 'idle';
        case 'opencode':
          return opencodeService.isRunning(sessionId) ? 'running' : 'idle';
        case 'antigravity':
          return antigravityService.isRunning(sessionId) ? 'running' : 'idle';
        case 'pi': {
          if (runReceipts.hasActiveRun(sessionId)) return 'running';
          const agentSession = multiSessionManager.getAgentSession(entry.path);
          if (!agentSession) return 'idle';
          // Pi agentSession has no synchronous isStreaming flag we can rely on
          // across module boundaries, so fall back to registry status.
          return entry.status === 'running' ? 'running' : 'idle';
        }
        default:
          return 'idle';
      }
    };

    const poll = (): void => {
      const current = checkStatus();
      const elapsed = Date.now() - start;
      if (current === targetStatus) {
        sendJson(res, 200, {
          sessionId,
          status: current,
          waitedMs: elapsed,
        } satisfies WaitResponse);
        return;
      }
      if (elapsed >= timeoutMs) {
        sendJson(res, 200, {
          sessionId,
          status: 'timeout',
          waitedMs: elapsed,
        } satisfies WaitResponse);
        return;
      }
      setTimeout(poll, Math.min(500, timeoutMs - elapsed));
    };

    poll();
  }

  function commandCodeRecordAsRegistryEntry(record: CommandCodeInternalSessionRecord): RegistryEntry {
    return {
      id: record.sessionId,
      path: record.sessionId,
      sdkType: 'commandcode',
      commandCodeNativeSessionId: record.nativeSessionId,
      cwd: record.cwd,
      model: record.modelSelector,
      firstMessage: record.firstMessage,
      messageCount: record.messageCount,
      createdAt: record.createdAt,
      lastActivity: record.updatedAt,
      status: record.state === 'running' ? 'running' : record.state === 'failed' || record.state === 'aborted' ? 'error' : 'idle',
    };
  }

  async function getNonCommandCodeRegistryEntry(sessionId: string): Promise<RegistryEntry | undefined> {
    const entry = await sessionRegistry.get(sessionId);
    return entry?.sdkType === 'commandcode' ? undefined : entry;
  }

  /**
   * Resolve a session by ANY identifier form — internal id, registry path,
   * Claude session id, OpenCode session id, or Antigravity conversation id.
   * Mirrors scripts/debug-where.mjs `findSessionEntry` so the screen-view and
   * transcript endpoints accept whatever id form the user reads off the UI.
   */
  async function resolveSessionEntry(identifier: string): Promise<RegistryEntry | undefined> {
    // Fast path: the common case is the internal id.
    const byId = await getNonCommandCodeRegistryEntry(identifier);
    if (byId) return byId;
    const entries = await sessionRegistry.listAll();
    return entries.filter((e) => e.sdkType !== 'commandcode').find(
      (e) =>
        e.path === identifier ||
        e.claudeSessionId === identifier ||
        e.opencodeSessionId === identifier ||
        e.antigravityConversationId === identifier,
    );
  }

  /** Parse `?expand=tools,thinking` into the projection options. */
  function parseScreenViewExpand(raw: string | null): { tools?: boolean; thinking?: boolean } {
    if (!raw) return {};
    const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
    const expand: { tools?: boolean; thinking?: boolean } = {};
    if (parts.includes('tools')) expand.tools = true;
    if (parts.includes('thinking')) expand.thinking = true;
    return expand;
  }

  /**
   * Resolve a Pi session file from a registry entry path.
   *
   * Pi registry entries store a session *directory* (e.g.
   * `~/.pi/agent/sessions/--root-pi-web-ui--/`), not a single `.jsonl` file.
   * This resolver picks the best `.jsonl` to feed into the replay-event reader
   * (`piSessionToReplayEvents`), using three strategies in order:
   *
   * 1. If `entryPath` is already a `.jsonl` file, use it directly.
   * 2. If the session is active in `multiSessionManager`, use the live agent's
   *    session file (the one the Pi SDK is actively writing to).
   * 3. Otherwise scan the directory for `*.jsonl` files and return the most
   *    recently modified one.
   *
   * Returns `null` when no readable `.jsonl` file can be found — callers
   * should treat that as an empty/valid-thin session.
   */
  async function resolvePiSessionFile(entryPath: string): Promise<string | null> {
    // 1. Already a .jsonl file — straightforward.
    try {
      const st = await stat(entryPath);
      if (st.isFile() && entryPath.endsWith('.jsonl')) {
        return entryPath;
      }
    } catch {
      // Path doesn't exist or is not stat-able — fall through.
    }

    // 2. Active Pi session — prefer the file the live agent is writing to.
    //    Iterate active sessions and pick the first whose sessionPath lives
    //    under the entry directory and still exists on disk.
    const allStatuses = multiSessionManager.getAllSessionStatuses();
    for (const status of allStatuses) {
      if (
        status.sessionPath.startsWith(entryPath) &&
        status.sessionPath.endsWith('.jsonl')
      ) {
        try {
          await stat(status.sessionPath);
          return status.sessionPath;
        } catch {
          continue; // stale reference — keep scanning.
        }
      }
    }

    // 3. Scan directory for .jsonl files, pick the most recently modified.
    try {
      const dirEntries = await readdir(entryPath);
      const jsonlFiles = dirEntries.filter((f) => f.endsWith('.jsonl'));
      if (jsonlFiles.length === 0) return null;

      let bestPath: string | null = null;
      let bestTime = 0;
      for (const file of jsonlFiles) {
        const fullPath = path.join(entryPath, file);
        try {
          const st = await stat(fullPath);
          if (st.mtimeMs > bestTime) {
            bestTime = st.mtimeMs;
            bestPath = fullPath;
          }
        } catch {
          // Skip unreadable entries.
        }
      }
      return bestPath;
    } catch {
      return null;
    }
  }

  /**
   * Load the common replay-event stream for a session, per runtime. All four
   * runtimes reduce to the same flat event shape so the shared projection can
   * consume them uniformly. Read-only — none of these loaders mutate state.
   */
  async function loadScreenViewEvents(entry: RegistryEntry): Promise<Array<Record<string, unknown>>> {
    switch (entry.sdkType) {
      case 'pi': {
        const resolved = await resolvePiSessionFile(entry.path);
        if (!resolved) return [];
        return await piSessionToReplayEvents(resolved);
      }
      case 'claude':
        return await claudeService.getReplayEvents(entry.id);
      case 'opencode':
        return await opencodeService.getReplayEvents(entry.id);
      case 'antigravity':
        return await antigravityService.getReplayEvents(entry.id);
      default:
        return [];
    }
  }

  /**
   * Build and return the read-only screen view for a resolved session. Never
   * starts a session, sends a prompt, or writes registry/session state — it
   * only reads replay events and runs the pure shared projection. A thin/empty
   * session yields a valid (empty) view rather than an error.
   */
  async function handleScreenView(
    res: ServerResponse,
    entry: RegistryEntry,
    query: URLSearchParams,
  ): Promise<void> {
    const expand = parseScreenViewExpand(query.get('expand'));
    let events: Array<Record<string, unknown>>;
    try {
      events = await loadScreenViewEvents(entry);
    } catch (err) {
      logger.errorObject('Failed to load screen-view events', err);
      sendJson(res, 500, { error: 'Failed to build screen view', code: ErrorCode.INTERNAL_ERROR });
      return;
    }

    const screenView = projectDefaultViewFromEvents(events, { expand });
    const markdown = renderScreenViewMarkdown(screenView);

    sendJson(res, 200, {
      sessionId: entry.id,
      runtime: entry.sdkType as SessionRuntime,
      view: 'screen',
      expanded: screenView.expanded,
      screenView,
      markdown,
      source: {
        sessionId: entry.id,
        displayName: entry.firstMessage?.slice(0, 50) ?? entry.id,
        sdkType: entry.sdkType,
        cwd: entry.cwd,
        createdAt: entry.createdAt,
        lastActivity: entry.lastActivity,
      },
    } satisfies ScreenViewResponse);
  }

  async function loadSessionTranscript(
    entry: RegistryEntry,
    scope: 'visible_recent' | 'visible_full',
  ): Promise<{ transcript: VisibleTranscript; error?: string }> {
    const source = {
      sessionId: entry.id,
      displayName: entry.firstMessage?.slice(0, 50) ?? entry.id,
      sdkType: entry.sdkType,
      cwd: entry.cwd,
      createdAt: entry.createdAt,
      lastActivity: entry.lastActivity,
    };

    if (entry.sdkType === 'pi') {
      const adapted = await extractPiTranscript(entry.path, source, scope);
      return adapted;
    }
    if (entry.sdkType === 'claude') {
      return extractClaudeTranscript(
        (sid) => claudeService.loadSessionHistory(sid),
        entry.id,
        source,
        scope,
      );
    }
    if (entry.sdkType === 'opencode') {
      return extractOpenCodeTranscript(opencodeService, entry.id, source, scope);
    }
    if (entry.sdkType === 'antigravity') {
      const events = await antigravityService.getReplayEvents(entry.id);
      const { replayEventsToVisibleItems, buildVisibleTranscript } = await import('../../session-transfer/visible-transcript.js');
      return {
        transcript: buildVisibleTranscript(replayEventsToVisibleItems(events), source, scope),
      };
    }
    if (entry.sdkType === 'devin') {
      const events = (await devinService?.getReplayEvents(entry.id)) ?? [];
      const { replayEventsToVisibleItems, buildVisibleTranscript } = await import('../../session-transfer/visible-transcript.js');
      return {
        transcript: buildVisibleTranscript(replayEventsToVisibleItems(events), source, scope),
      };
    }
    return {
      transcript: {
        scope,
        itemCount: 0,
        truncated: false,
        items: [],
        source,
      },
      error: `Transcript not supported for runtime: ${entry.sdkType}`,
    };
  }

  async function handleSessionTranscript(
    _req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
    query: URLSearchParams,
  ): Promise<void> {
    try {
      const commandCodeEntry = await commandCodeService?.findSession(sessionId);
      if (commandCodeEntry) {
        if (query.get('view') === 'screen') {
          const events = await commandCodeService!.getReplayEvents(commandCodeEntry.sessionId);
          const screenView = projectDefaultViewFromEvents(commandCodeEventsToScreenEvents(events), { expand: parseScreenViewExpand(query.get('expand')) });
          sendJson(res, 200, {
            sessionId: commandCodeEntry.sessionId, runtime: 'commandcode', view: 'screen', expanded: screenView.expanded,
            screenView, markdown: renderScreenViewMarkdown(screenView),
            source: { sessionId: commandCodeEntry.sessionId, displayName: commandCodeEntry.firstMessage?.slice(0, 50) || commandCodeEntry.sessionId, sdkType: 'commandcode', cwd: commandCodeEntry.cwd, createdAt: commandCodeEntry.createdAt, lastActivity: commandCodeEntry.updatedAt },
          } satisfies ScreenViewResponse);
        } else {
          const scope = query.get('scope') === 'visible_full' ? 'visible_full' : 'visible_recent';
          sendJson(res, 200, await commandCodeTranscript(commandCodeEntry, scope));
        }
        return;
      }
      const entry = await resolveSessionEntry(sessionId);
      if (!entry) {
        sendJson(res, 404, enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, 'Session not found'));
        return;
      }

      // view=screen → faithful read-only "what the user sees" projection.
      // Additive: when `view` is absent the existing transcript behaviour is
      // unchanged (regression-safe).
      if (query.get('view') === 'screen') {
        await handleScreenView(res, entry, query);
        return;
      }

      const scope = (query.get('scope') === 'visible_full' ? 'visible_full' : 'visible_recent') as
        | 'visible_recent'
        | 'visible_full';

      // §8: honour a caller-supplied limit instead of always capping
      // visible_recent at 20. Junk or oversized limits are loud 400s.
      const TRANSCRIPT_MAX_LIMIT = 500;
      let limit: number | undefined;
      const limitParam = query.get('limit');
      if (limitParam !== null) {
        const parsed = Number(limitParam);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > TRANSCRIPT_MAX_LIMIT) {
          sendJson(res, 400, enrichedErrorBody(
            ErrorCode.INVALID_REQUEST,
            `limit must be an integer between 1 and ${TRANSCRIPT_MAX_LIMIT}`,
          ));
          return;
        }
        limit = parsed;
      }
      // A custom window wider than the recent cap needs the full extraction.
      const effectiveScope = limit !== undefined && limit > 20 && scope === 'visible_recent'
        ? 'visible_full'
        : scope;

      const loaded = await loadSessionTranscript(entry, effectiveScope);
      const transcriptResult = loaded.transcript;
      const transcriptError = loaded.error;
      if (transcriptError && transcriptResult.itemCount === 0) {
        sendJson(res, 404, { error: transcriptError, code: ErrorCode.EMPTY_TRANSCRIPT });
        return;
      }

      let t = transcriptResult;
      if (limit !== undefined && t.items.length > limit) {
        t = { ...t, items: t.items.slice(-limit), itemCount: limit, truncated: true };
      }
      sendJson(res, 200, {
        sessionId: entry.id,
        runtime: entry.sdkType as SessionRuntime,
        scope: t.scope,
        itemCount: t.itemCount,
        truncated: t.truncated,
        ...(limit !== undefined ? { limit } : {}),
        items: t.items,
        source: t.source,
      } satisfies TranscriptResponse & { limit?: number });
    } catch (err) {
      logger.errorObject('Failed to build transcript', err);
      sendJson(res, 500, { error: 'Failed to build transcript', code: ErrorCode.INTERNAL_ERROR });
    }
  }

  async function handleSessionTransfer(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
  ): Promise<void> {
    const body = await readJsonBody<TransferSessionRequest>(req);
    if (!body) {
      sendJson(res, 400, { error: 'Request body required', code: ErrorCode.INVALID_REQUEST });
      return;
    }

    const targetSdk = body.createNew && !body.targetRuntime ? undefined : body.targetRuntime;
    if (body.createNew && !body.targetRuntime) {
      sendJson(res, 400, { error: 'targetRuntime is required when createNew is true', code: ErrorCode.INVALID_REQUEST });
      return;
    }
    if (targetSdk === 'commandcode') {
      sendJson(res, 400, enrichedErrorBody(ErrorCode.UNSUPPORTED_OPERATION, 'Session transfer to Command Code is not supported through the Internal API'));
      return;
    }
    // B2: a transfer that creates a new target session is a create.
    if (body.createNew && targetSdk) {
      try {
        admission.assertCreateAdmissible(targetSdk as SessionRuntime);
      } catch (error) {
        if (!(error instanceof AdmissionCapacityError)) throw error;
        sendAdmissionRefusal(res, error);
        return;
      }
    }

    const entry = await getNonCommandCodeRegistryEntry(sessionId);
    if (!entry) {
      sendJson(res, 404, enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, 'Source session not found'));
      return;
    }

    // Lazy-import the Pi session dir resolution. Default matches the
    // multi-session-manager's convention.
    const piSessionDir = config.sessionDir
      || process.env.PI_SESSIONS_DIR
      || `${config.piAgentDir}/sessions`;

    const transferService = new TransferService({
      registry: sessionRegistry,
      claudeService,
      opencodeService,
      antigravityService,
      commandCodeService,
      piSessionDir,
      isPiSessionBusy: (sessionPath: string) => {
        const status = multiSessionManager.getSessionStatus(sessionPath)?.status;
        return status === 'busy' || status === 'streaming';
      },
      abortPiPrompt: (sessionPath: string) => multiSessionManager.abort(sessionPath),
      createPiSession: async (cwd: string) => {
        const status = await multiSessionManager.createAndSubscribe(internalClientId, cwd);
        const createdModel = multiSessionManager.getAgentSession(status.sessionPath)?.model;
        try {
          assertResolvedPiModelAllowed(
            createdModel ? `${createdModel.provider}/${createdModel.id}` : undefined,
            blockedPiProviders,
          );
        } catch (error) {
          multiSessionManager.unsubscribeClient(internalClientId, status.sessionPath);
          await multiSessionManager.disposeLoadedSession?.(status.sessionPath);
          await archiveSessionPathBeforeDelete(status.sessionPath);
          await unlink(status.sessionPath).catch(() => undefined);
          await sessionRegistry.delete(status.sessionId);
          throw error;
        }
        return { sessionId: status.sessionId, sessionPath: status.sessionPath };
      },
      sendPiPrompt: async (sessionPath: string, message: string, onEvent: (event: unknown) => void, cwd?: string) => {
        const transferClientId = `${internalClientId}-transfer`;
        let hydrated = false;
        if (!multiSessionManager.getSessionStatus(sessionPath)) {
          await multiSessionManager.subscribeClient(transferClientId, sessionPath, cwd);
          hydrated = true;
        }
        const targetSessionId = multiSessionManager.getAgentSession(sessionPath)?.sessionId;
        if (!targetSessionId) {
          if (hydrated) multiSessionManager.unsubscribeClient(transferClientId, sessionPath);
          throw new Error(`Pi session not loaded: ${sessionPath}`);
        }
        try {
          await withPiModelLock(targetSessionId, async () => {
            const targetModel = multiSessionManager.getAgentSession(sessionPath)?.model;
            assertResolvedPiModelAllowed(
              targetModel ? `${targetModel.provider}/${targetModel.id}` : undefined,
              blockedPiProviders,
            );
            let observing = true;
            const transferObserver = (event: unknown) => {
              onEvent(event);
              if (typeof event === 'object' && event !== null && (event as { type?: unknown }).type === 'agent_start') {
                // The transfer response is acceptance-based, so do not retain
                // an observer for a later/stalled target turn.
                multiSessionManager.removeApiObserver(sessionPath, transferObserver);
                observing = false;
              }
            };
            multiSessionManager.addApiObserver(sessionPath, transferObserver);
            try {
              await multiSessionManager.prompt(sessionPath, message);
            } finally {
              if (observing) multiSessionManager.removeApiObserver(sessionPath, transferObserver);
            }
          });
        } finally {
          if (hydrated) multiSessionManager.unsubscribeClient(transferClientId, sessionPath);
        }
      },
    });

    try {
      if (!body.createNew && body.targetSessionId) {
        const targetEntry = await sessionRegistry.get(body.targetSessionId)
          ?? await sessionRegistry.getByPath(body.targetSessionId);
        if (targetEntry) {
          if (targetEntry.sdkType === 'commandcode') {
            sendJson(res, 400, enrichedErrorBody(ErrorCode.UNSUPPORTED_OPERATION, 'Session transfer to Command Code is not supported through the Internal API'));
            return;
          }
          const policyError = executionPolicyError(targetEntry);
          if (policyError) {
            const response: TransferSessionResponse = {
              success: false,
              sourceSessionId: sessionId,
              targetSessionId: targetEntry.id,
              createdNewSession: false,
              targetRuntime: targetEntry.sdkType as SessionRuntime,
              error: { code: policyError.code, message: policyError.message },
            };
            sendJson(res, 403, response);
            return;
          }
        }
      }

      const result = await transferService.executeTransfer({
        sourceSessionId: sessionId,
        targetSessionId: body.targetSessionId,
        createNew: body.createNew,
        targetSdkType: targetSdk,
        targetCwd: body.targetCwd ?? entry.cwd,
        scope: body.scope ?? 'visible_recent',
        sourceDisplayName: body.sourceDisplayName,
        // Contract 1.46.0: a Claude target created here must be SDK-backed.
        requireClaudeBackend: 'sdk-subscription',
      });

      if (result.success && result.createdNewSession && result.targetSessionId) {
        onSessionCreated?.(result.targetSessionId, result.targetSessionPath ?? result.targetSessionId, result.targetSdkType ?? 'pi');
      }

      const response: TransferSessionResponse = {
        success: result.success,
        sourceSessionId: result.sourceSessionId,
        targetSessionId: result.targetSessionId || undefined,
        createdNewSession: result.createdNewSession,
        targetSessionPath: result.targetSessionPath,
        targetRuntime: (result.targetSdkType as SessionRuntime | undefined) ?? (targetSdk as SessionRuntime | undefined),
        error: result.error,
      };
      const responseStatus = result.success
        ? 200
        : result.error?.code === ErrorCode.PROVIDER_NOT_ALLOWED
          || result.error?.code === ErrorCode.CLAUDE_BACKEND_NOT_ALLOWED
          ? 403
          : 400;
      sendJson(res, responseStatus, response);
    } catch (err) {
      logger.errorObject('Transfer failed', err);
      sendJson(res, 500, {
        success: false,
        sourceSessionId: sessionId,
        createdNewSession: false,
        error: {
          code: ErrorCode.TRANSFER_DISPATCH_FAILED,
          message: err instanceof Error ? err.message : 'Transfer failed',
        },
      } satisfies TransferSessionResponse);
    }
  }

  async function handleBatchCreate(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const raw = await readJsonBody<unknown>(req);
    const parsed = batchCreateBodySchema.safeParse(raw);
    if (!parsed.success) {
      sendJson(res, 400, {
        error: parsed.error.issues[0]?.message ?? 'sessions[] is required and must be non-empty',
        code: ErrorCode.INVALID_REQUEST,
        details: parsed.error.issues,
      });
      return;
    }
    const body: BatchCreateRequest = { sessions: parsed.data.sessions as BatchCreateEntry[] };

    const results = await mapWithConcurrency(body.sessions, BATCH_CONCURRENCY_LIMIT, async (entry, index) => {
      // B2: each entry is a create; pressure can change mid-batch, so gate per entry.
      try {
        admission.assertCreateAdmissible(entry.runtime as SessionRuntime);
      } catch (error) {
        if (!(error instanceof AdmissionCapacityError)) throw error;
        return {
          index,
          success: false,
          runtime: entry.runtime,
          error: {
            code: ErrorCode.ADMISSION_CAPACITY_EXHAUSTED,
            ...admissionRefusalFields(error),
            message: error.message,
            retryAfterSeconds: error.retryAfterSeconds,
          },
        };
      }
      // C4 (contract 1.53.0): per-entry dispatch preflight before any runtime
      // work — effective cwd always (same resolution as single create,
      // correction 01), plus the entry's declared paths/tools on the entry
      // runtime's child PATH.
      const entryPreflight = await runDispatchPreflight({
        cwd: resolveEffectiveCreateCwd(entry.cwd),
        paths: entry.preflight?.paths,
        tools: entry.preflight?.tools,
        pathEnv: runtimeChildPathEnv(entry.runtime),
      });
      if (!entryPreflight.ok) {
        return {
          index,
          success: false,
          runtime: entry.runtime,
          error: {
            code: ErrorCode.PREFLIGHT_FAILED,
            message: formatPreflightProblem(entryPreflight),
            failures: entryPreflight.failures,
          },
        };
      }
      try {
        // Reuse the single-session create logic by invoking it against a
        // throwaway response collector, then translate to a result item.
        const { createOneSession } = await import('./batch-helpers.js');
        const created = await createOneSession({
          entry,
          deps: {
            claudeService,
            opencodeService,
            antigravityService,
            multiSessionManager,
            sessionRegistry,
            piService,
            internalClientId,
            cleanupRejectedSession: cleanupRejectedCreatedSession,
            blockedPiProviders,
            commandCodeService,
            devinService,
          },
        });
        // Contract 1.30.0 origin provenance: best-effort tag mirroring the
        // single-session create path.
        let agentOsCaptureStored: 'enabled' | 'disabled' | undefined;
        // Contract 1.65.0 (command-centre step 1k): per-entry class, resolved
        // exactly like the single-create path (declared or server-derived).
        const entrySessionClass = resolveCreateSessionClass(entry.sessionClass);
        try {
          await sessionRegistry.upsert({
            id: created.sessionId,
            sdkType: created.runtime as SdkType,
            cwd: created.cwd,
            origin: 'internal-api',
            ...(entry.agentOsCapture ? { agentOsCapture: entry.agentOsCapture } : {}),
            ...(entrySessionClass ? { sessionClass: entrySessionClass } : {}),
          });
          if (entry.agentOsCapture) agentOsCaptureStored = entry.agentOsCapture;
        } catch (originError) {
          logger.warn('Failed to tag batch session origin:', originError);
        }
        onSessionCreated?.(created.sessionId, created.sessionPath, created.runtime);
        // Contract 1.54.0 (C5, correction 01): batch children get the same
        // lineage as single creates — header, per-entry body parentSessionId
        // (native-marked since 1.63.0), then peer-credential caller
        // resolution. Best-effort, like origin tagging; a linkage failure
        // never fails the batch entry.
        let batchLink: { parentSessionId: string; parentSource: ParentLinkSource } | null = null;
        try {
          batchLink = await linkChildFromRequest(req, {
            sessionId: created.sessionId,
            sessionPath: created.sessionPath,
            runtime: created.runtime,
            model: created.model,
            modelSelector: created.modelSelector,
            cwd: created.cwd,
          }, entry.parentSessionId, entry.parentKind);
        } catch (linkError) {
          logger.warn('batch child linkage failed (non-fatal):', linkError instanceof Error ? linkError.message : String(linkError));
        }
        const result: BatchCreateResultItem = {
          index,
          success: true,
          sessionId: created.sessionId,
          sessionPath: created.sessionPath,
          runtime: created.runtime,
          model: created.model,
          modelSelector: created.modelSelector,
          executionInstanceId: created.executionInstanceId,
          effort: created.effort as BatchCreateResultItem['effort'],
          defaultEffort: created.defaultEffort,
          cwd: created.cwd,
          ...(created.thinkingLevelNote ? { thinkingLevelNote: created.thinkingLevelNote } : {}),
          ...(agentOsCaptureStored ? { agentOsCapture: agentOsCaptureStored } : {}),
          ...(entrySessionClass ? { sessionClass: entrySessionClass } : {}),
          ...(batchLink ? { parentSessionId: batchLink.parentSessionId, parentSource: batchLink.parentSource } : {}),
        };
        // Optional per-entry create-time pin (see POST /sessions pin field).
        if (entry.pin) {
          const pinResult = pinExpiry
            ? await pinExpiry.applyPin(created.sessionId, {
                ttlSeconds: entry.pinTtlSeconds,
                sessionPath: created.sessionPath,
                runtime: created.runtime,
                label: 'internal-api:batch',
              })
            : await pinWithoutExpiry(created.sessionId);
          Object.assign(result, pinResponseFields(pinResult));
        }
        return result;
      } catch (err) {
        return {
          index,
          success: false,
          runtime: entry.runtime,
          error: {
            code: err instanceof RuntimeOpError
              ? err.code
              : err instanceof CommandCodeRuntimeError && err.code === 'plan_ineligible'
                ? ErrorCode.COMMANDCODE_PLAN_INELIGIBLE
                : err instanceof CommandCodeRuntimeError && err.code === 'effort_unsupported'
                  ? ErrorCode.COMMANDCODE_EFFORT_UNSUPPORTED
                  : ErrorCode.SESSION_CREATE_FAILED,
            message: err instanceof Error ? err.message : 'Failed to create session',
          },
        };
      }
    });

    const createdCount = results.filter((r) => r.success).length;
    sendJson(res, 200, {
      created: results,
      createdCount,
      failedCount: results.length - createdCount,
    } satisfies BatchCreateResponse);
  }

  async function handleBatchPrompt(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const raw = await readJsonBody<unknown>(req);
    const parsed = batchPromptBodySchema.safeParse(raw);
    if (!parsed.success) {
      sendJson(res, 400, {
        error: parsed.error.issues[0]?.message ?? 'prompts[] is required and must be non-empty',
        code: ErrorCode.INVALID_REQUEST,
        details: parsed.error.issues,
      });
      return;
    }
    const body: BatchPromptRequest = {
      prompts: parsed.data.prompts as BatchPromptRequest['prompts'],
      parallel: parsed.data.parallel,
    };

    const parallel = body.parallel !== false;

    const runOne = async (entry: BatchPromptRequest['prompts'][number], index: number): Promise<BatchPromptResultItem> => {
      const injection = detectPromptInjection(entry.message);
      if (injection.recommendation === 'block') {
        return {
          index,
          sessionId: entry.sessionId,
          success: false,
          error: { code: ErrorCode.PROMPT_INJECTION, message: 'Prompt blocked by safety filter' },
        };
      }
      let reservedRunId: string | undefined;
      try {
        const commandCodeRecord = await commandCodeService?.findSession(entry.sessionId);
        const reg = commandCodeRecord
          ? commandCodeRecordAsRegistryEntry(commandCodeRecord)
          : await getNonCommandCodeRegistryEntry(entry.sessionId);
        if (!reg) {
          return {
            index,
            sessionId: entry.sessionId,
            success: false,
            error: { code: ErrorCode.SESSION_NOT_FOUND, message: 'Session not found' },
          };
        }

        // Fail-closed BEFORE any receipt/admission/runtime call: a disabled
        // OpenCode must reject with the contracted error, not proceed to
        // dispatch (spawn/attach via ensureServer) or leave a started receipt.
        if (reg.sdkType === 'opencode' && !opencodeService.isEnabled()) {
          return {
            index,
            sessionId: entry.sessionId,
            success: false,
            error: { code: ErrorCode.OPENCODE_UNAVAILABLE, message: 'OpenCode runtime is disabled (OPENCODE_ENABLED=false)' },
          };
        }

        const beginInput = {
          sessionId: entry.sessionId,
          runtime: reg.sdkType as SessionRuntime,
          executionInstanceId: resolveExecutionInstanceId(reg),
          model: currentRunModel(reg),
          modelSelector: commandCodeRecord?.modelSelector ?? modelSelectorForEntry(reg),
          message: entry.message,
          mode: 'prompt' as const,
          verbosity: 'answers' as const,
          detach: false,
          idempotencyKey: entry.idempotencyKey,
          ...(commandCodeRecord ? {
            effort: commandCodeRecord.effort,
            defaultEffort: commandCodeRecord.defaultEffort,
          } : {}),
          ...(reg.sdkType === 'pi' && config.validationMode
            ? { phase7Shadow: classifyPhase7PiShadow({ sessionId: entry.sessionId, message: entry.message }) }
            : {}),
        };

        // As with the single-prompt route, an idempotent retry must be
        // replayable while the runtime is still busy.
        try {
          if (entry.idempotencyKey !== undefined) {
            const existing = await runReceipts.findExistingRun(beginInput);
            if (existing?.kind === 'conflict') {
              return {
                index,
                sessionId: entry.sessionId,
                success: false,
                runId: existing.receipt.runId,
                receipt: existing.receipt,
                error: { code: ErrorCode.IDEMPOTENCY_KEY_CONFLICT, message: 'Idempotency key was already used for a different prompt' },
              };
            }
            if (existing?.kind === 'duplicate') {
              const completed = existing.receipt.status === 'completed';
              return {
                index,
                sessionId: entry.sessionId,
                success: completed,
                runId: existing.receipt.runId,
                duplicate: true,
                receipt: existing.receipt,
                error: completed ? undefined : {
                  code: existing.receipt.errorCode ?? ErrorCode.SESSION_BUSY,
                  message: `Existing run is ${existing.receipt.status}`,
                },
              };
            }
          }
        } catch (error) {
          if (error instanceof IdempotencyKeyValidationError) {
            return {
              index,
              sessionId: entry.sessionId,
              success: false,
              error: { code: ErrorCode.INVALID_REQUEST, message: error.message },
            };
          }
          throw error;
        }

        const providerPolicyError = executionPolicyError(reg);
        if (providerPolicyError) {
          return {
            index,
            sessionId: entry.sessionId,
            success: false,
            error: { code: providerPolicyError.code, message: providerPolicyError.message },
          };
        }

        const isBusy = reg.sdkType === 'claude'
          ? claudeService.isRunning(entry.sessionId)
          : reg.sdkType === 'opencode'
            ? opencodeService.isRunning(entry.sessionId)
            : reg.sdkType === 'commandcode'
              ? Boolean(commandCodeService?.isRunning(entry.sessionId) || commandCodeRecord?.state === 'running')
              : false;
        if (isBusy) {
          return {
            index,
            sessionId: entry.sessionId,
            success: false,
            error: { code: ErrorCode.SESSION_BUSY, message: 'Session is currently busy' },
          };
        }

        // Contract 1.61.0: a capped Claude profile refuses before a receipt exists.
        const fullProfile = profileCapacityFull(reg);
        if (fullProfile) {
          return {
            index,
            sessionId: entry.sessionId,
            success: false,
            error: { code: ErrorCode.PROFILE_CAPACITY_EXHAUSTED, message: profileCapacityMessage(fullProfile) },
          };
        }

        let reservation;
        try {
          reservation = await runReceipts.beginRun(beginInput);
        } catch (error) {
          if (error instanceof IdempotencyKeyValidationError) {
            return {
              index,
              sessionId: entry.sessionId,
              success: false,
              error: { code: ErrorCode.INVALID_REQUEST, message: error.message },
            };
          }
          throw error;
        }

        if (reservation.kind === 'conflict') {
          return {
            index,
            sessionId: entry.sessionId,
            success: false,
            runId: reservation.receipt.runId,
            receipt: reservation.receipt,
            error: { code: ErrorCode.IDEMPOTENCY_KEY_CONFLICT, message: 'Idempotency key was already used for a different prompt' },
          };
        }
        if (reservation.kind === 'duplicate') {
          const completed = reservation.receipt.status === 'completed';
          return {
            index,
            sessionId: entry.sessionId,
            success: completed,
            runId: reservation.receipt.runId,
            duplicate: true,
            receipt: reservation.receipt,
            error: completed ? undefined : {
              code: reservation.receipt.errorCode ?? ErrorCode.SESSION_BUSY,
              message: `Existing run is ${reservation.receipt.status}`,
            },
          };
        }

        const runId = reservation.receipt.runId;
        reservedRunId = runId;
        if (reservation.receipt.phase7Shadow) logPhase7Shadow(runId, reservation.receipt.phase7Shadow);
        let busyAfterReservation: boolean;
        try {
          busyAfterReservation = reg.sdkType === 'claude'
            ? claudeService.isRunning(entry.sessionId)
            : reg.sdkType === 'opencode'
              ? opencodeService.isRunning(entry.sessionId)
              : reg.sdkType === 'antigravity'
                ? antigravityService.isRunning(entry.sessionId)
                : reg.sdkType === 'commandcode'
                  ? Boolean(commandCodeService?.isRunning(entry.sessionId) || commandCodeRecord?.state === 'running')
                  : (() => {
                      const status = multiSessionManager.getSessionStatus?.(reg.path)?.status;
                      return status === 'busy' || status === 'streaming';
                    })();
        } catch (error) {
          await runReceipts.rejectBeforeDispatch(runId, { status: 'failed', errorCode: ErrorCode.INTERNAL_ERROR }).catch(() => undefined);
          logger.errorObject(`Failed to re-check session state for batch run ${runId}`, error);
          return {
            index,
            sessionId: entry.sessionId,
            success: false,
            runId,
            error: { code: ErrorCode.INTERNAL_ERROR, message: 'Failed to verify session state' },
          };
        }
        if (busyAfterReservation) {
          await runReceipts.rejectBeforeDispatch(runId, { status: 'cancelled', errorCode: ErrorCode.SESSION_BUSY });
          return {
            index,
            sessionId: entry.sessionId,
            success: false,
            runId,
            error: { code: ErrorCode.SESSION_BUSY, message: 'Session is currently busy' },
          };
        }
        // Acquire admission BEFORE marking the run started: an admission refusal
        // must reject the reserved receipt cleanly (not leave it 'started') and
        // surface the contracted ADMISSION_CAPACITY_EXHAUSTED + reason — never a
        // generic RUNTIME_ERROR or a stranded started receipt. The lease is
        // passed through to executePromptWithReceipt so it is not re-acquired.
        let batchAdmissionLease: { release: () => void };
        try {
          batchAdmissionLease = await admission.acquire(reg.sdkType as SessionRuntime, 'P2');
        } catch (error) {
          const capacityError = error instanceof AdmissionCapacityError ? error : new AdmissionCapacityError('global_limit');
          const code = refusalCode(capacityError);
          await runReceipts.rejectBeforeDispatch(runId, { status: 'cancelled', errorCode: code }).catch(() => undefined);
          return {
            index,
            sessionId: entry.sessionId,
            success: false,
            runId,
            error: {
              code,
              ...admissionRefusalFields(capacityError),
              message: capacityError.message,
              retryAfterSeconds: refusalRetryAfter(capacityError),
            },
          };
        }
        runReceipts.attachLease(runId, batchAdmissionLease);
        try {
          await runReceipts.markStarted(runId);
        } catch (error) {
          await runReceipts.rejectBeforeDispatch(runId, { status: 'failed', errorCode: ErrorCode.INTERNAL_ERROR }).catch(() => undefined);
          logger.errorObject(`Failed to start batch run receipt ${runId}`, error);
          return {
            index,
            sessionId: entry.sessionId,
            success: false,
            runId,
            error: { code: ErrorCode.INTERNAL_ERROR, message: 'Failed to start run' },
          };
        }
        const collector = createEventCollector();
        await withCorrelation({
          runId,
          sessionId: entry.sessionId,
          runtime: reg.sdkType,
          executionInstanceId: beginInput.executionInstanceId,
        }, () => executePromptWithReceipt(
          runId,
          entry.sessionId,
          reg.sdkType as SessionRuntime,
          entry.message,
          'prompt',
          (event) => collectAnswerEvent(collector, event),
          (error) => {
            if (error) collector.error = error;
            collector.complete = true;
          },
          batchAdmissionLease,
        ));
        if (collector.error) {
          return {
            index,
            sessionId: entry.sessionId,
            success: false,
            runId,
            error: { code: ErrorCode.RUNTIME_ERROR, message: 'Runtime prompt failed. Inspect diagnostics using the returned runId.' },
          };
        }
        return {
          index,
          sessionId: entry.sessionId,
          success: true,
          runId,
          content: collector.textParts.join(''),
          tokens: collector.usage,
        };
      } catch (error) {
        const providerError = isExecutionPolicyError(error) ? error : undefined;
        return {
          index,
          sessionId: entry.sessionId,
          success: false,
          runId: reservedRunId,
          error: {
            code: providerError ? providerError.code : ErrorCode.RUNTIME_ERROR,
            message: providerError?.message ?? 'Runtime prompt failed. Inspect diagnostics using the returned runId.',
          },
        };
      }
    };

    const results = parallel
      ? await mapWithConcurrency(body.prompts, BATCH_CONCURRENCY_LIMIT, (p, i) => runOne(p, i))
      : await body.prompts.reduce(async (acc, p, i) => {
          const list = await acc;
          list.push(await runOne(p, i));
          return list;
        }, Promise.resolve([] as Awaited<ReturnType<typeof runOne>>[]));

    const successCount = results.filter((r) => r.success).length;
    sendJson(res, 200, {
      results,
      successCount,
      failedCount: results.length - successCount,
    } satisfies BatchPromptResponse);
  }

  async function handleAggregateUsage(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await readJsonBody<AggregateUsageRequest>(req);
    if (!body || !Array.isArray(body.sessionIds)) {
      sendJson(res, 400, { error: 'sessionIds[] is required', code: ErrorCode.INVALID_REQUEST });
      return;
    }

    const perSession: AggregateUsageResponse['perSession'] = [];
    const missing: string[] = [];
    let input = 0, output = 0, total = 0, cost = 0;

    for (const sessionId of body.sessionIds) {
      try {
        const detail = await buildSessionDetail(sessionId);
        if (!detail) {
          missing.push(sessionId);
          continue;
        }
        const t = detail.tokens ?? { input: 0, output: 0, total: 0 };
        const c = detail.cost ?? 0;
        input += t.input;
        output += t.output;
        total += t.total;
        cost += c;
        perSession.push({
          sessionId,
          runtime: detail.runtime,
          input: t.input,
          output: t.output,
          total: t.total,
          cost: c,
        });
      } catch {
        missing.push(sessionId);
      }
    }

    sendJson(res, 200, {
      sessionIds: body.sessionIds,
      counted: perSession.map((p) => p.sessionId),
      missing,
      totals: { input, output, total, cost },
      perSession,
    } satisfies AggregateUsageResponse);
  }

  async function handleListPendingApprovals(
    _req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
  ): Promise<void> {
    const entry = await getNonCommandCodeRegistryEntry(sessionId);
    if (!entry) {
      sendJson(res, 404, enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, 'Session not found'));
      return;
    }

    let status: 'idle' | 'running' = 'idle';
    if (entry.sdkType === 'claude') status = claudeService.isRunning(sessionId) ? 'running' : 'idle';
    else if (entry.sdkType === 'opencode') status = opencodeService.isRunning(sessionId) ? 'running' : 'idle';
    else if (entry.sdkType === 'antigravity') status = antigravityService.isRunning(sessionId) ? 'running' : 'idle';

    const approvals = entry.sdkType === 'claude'
      ? claudeService.listPendingAskUserQuestionsForSession(sessionId)
      : [];
    sendJson(res, 200, {
      sessionId,
      runtime: entry.sdkType as SessionRuntime,
      status,
      approvals,
    } satisfies PendingApprovalsResponse);
  }

  // ─── Watch endpoints (long-horizon validation) ───────────────────────────

  async function handleRegisterWatch(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
  ): Promise<void> {
    const body = await readJsonBody<RegisterWatchRequest>(req);
    if (!body || !Array.isArray(body.conditions) || body.conditions.length === 0) {
      sendJson(res, 400, { error: 'conditions[] is required and must be non-empty', code: ErrorCode.INVALID_REQUEST });
      return;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'expectedGeneration')
      && body.expectedGeneration !== null
      && (typeof body.expectedGeneration !== 'string' || body.expectedGeneration.length === 0 || body.expectedGeneration.length > 200)) {
      sendJson(res, 400, { error: 'expectedGeneration must be null or a non-empty string up to 200 characters', code: ErrorCode.INVALID_REQUEST });
      return;
    }

    // Resolve the subject across runtimes: Command Code sessions are watch
    // subjects too (contract 1.23.0) — they live outside the session registry,
    // so resolve them via their service before falling back to the registry.
    const commandCodeSubject = await commandCodeService?.findSession(sessionId);
    const entry = commandCodeSubject ? undefined : await getNonCommandCodeRegistryEntry(sessionId);
    if (!entry && !commandCodeSubject) {
      sendJson(res, 404, enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, 'Session not found'));
      return;
    }

    // Wake-target validation lives here (not the manager) because existence
    // is a registry question, and the watch layer must stay registry-free.
    if (body.onFire !== undefined) {
      if (typeof body.onFire !== 'object' || body.onFire === null || typeof (body.onFire as { targetSessionId?: unknown }).targetSessionId !== 'string') {
        sendJson(res, 400, { error: 'onFire must be an object with a targetSessionId', code: ErrorCode.INVALID_REQUEST });
        return;
      }
      const target = (body.onFire as { targetSessionId: string }).targetSessionId.trim();
      if (!target) {
        sendJson(res, 400, { error: 'onFire.targetSessionId must be a non-empty session id', code: ErrorCode.INVALID_REQUEST });
        return;
      }
      if (target === sessionId) {
        sendJson(res, 400, {
          error: 'onFire.targetSessionId cannot target the watched session itself: an idle session produces no events for a watch to act on, and a streaming one would self-continue. Watch the child, wake the parent.',
          code: ErrorCode.INVALID_REQUEST,
        });
        return;
      }
      const commandCodeTarget = await commandCodeService?.findSession(target);
      const targetEntry = commandCodeTarget ? true : await getNonCommandCodeRegistryEntry(target);
      if (!targetEntry) {
        sendJson(res, 404, enrichedErrorBody(ErrorCode.SESSION_NOT_FOUND, `Wake target session not found: ${target}`));
        return;
      }
    }

    // For Pi/OpenCode/Command Code, ensure the persistent observer is attached
    // so events flow into the broker (and therefore the watch) even before any
    // prompt/SSE consumer. OpenCode also needs this for plugin-driven turns.
    if (commandCodeSubject) {
      attachCommandCodeObserverIfNeeded(commandCodeSubject.sessionId);
    } else if (entry!.sdkType === 'pi') {
      attachPiObserverIfNeeded(entry!.path);
    } else if (entry!.sdkType === 'opencode') {
      attachOpenCodeObserverIfNeeded(sessionId);
    }

    // Contract 1.34.0 watch surfacing: resolve the arming (parent) session
    // from X-Parent-Session (unresolvable -> silently unlinked, display-only).
    let sourceSessionId: string | undefined;
    let sourceBrokerKey: string | undefined;
    try {
      const headerValue = req.headers['x-parent-session'] as string | undefined;
      const parentLink = await childLinks.resolveParent(headerValue, undefined);
      if (parentLink) {
        sourceSessionId = parentLink.parentSessionId;
        sourceBrokerKey = parentLink.parentBrokerKey;
      }
    } catch { /* linkage is best-effort */ }

    try {
      const watch = await watchManager.register({
        sessionId: commandCodeSubject ? commandCodeSubject.sessionId : sessionId,
        sessionPath: entry ? entry.path : commandCodeSubject!.sessionId,
        runtime: (commandCodeSubject ? 'commandcode' : entry!.sdkType) as SessionRuntime,
        request: body,
        ...(sourceSessionId ? { sourceSessionId } : {}),
        ...(sourceBrokerKey ? { sourceBrokerKey } : {}),
      });
      sendJson(res, 201, watch);
    } catch (err) {
      if (err instanceof WatchValidationError) {
        sendJson(res, 400, { error: err.message, code: ErrorCode.INVALID_REQUEST });
        return;
      }
      if (err instanceof WatchGenerationMismatchError) {
        sendJson(res, 409, {
          error: err.message,
          code: ErrorCode.WATCH_GENERATION_MISMATCH,
          expectedGeneration: err.expectedGeneration,
          currentGeneration: err.currentGeneration,
          watchId: err.watchId,
        });
        return;
      }
      logger.errorObject('Failed to register watch', err);
      sendJson(res, 500, { error: 'Failed to register watch', code: ErrorCode.INTERNAL_ERROR });
    }
  }

  async function handleGetWatch(
    _req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
    query: URLSearchParams,
  ): Promise<void> {
    await watchManager.init();
    const watch = watchManager.get(sessionId);
    if (!watch) {
      sendJson(res, 404, { error: 'No watch registered for this session', code: ErrorCode.WATCH_NOT_FOUND });
      return;
    }
    // `?sinceIndex=N` returns only firings recorded after the caller's last
    // poll. `firingCount` stays the absolute total so the caller can compute
    // its next `sinceIndex`.
    const sinceRaw = query.get('sinceIndex');
    if (sinceRaw !== null) {
      const sinceIndex = parseInt(sinceRaw, 10);
      if (Number.isFinite(sinceIndex) && sinceIndex > 0) {
        watch.firings = watch.firings.slice(sinceIndex);
      }
    }
    sendJson(res, 200, watch);
  }

  async function handleDeleteWatch(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
  ): Promise<void> {
    // readJsonBody intentionally maps both an absent body and malformed JSON to
    // null for legacy routes. DELETE must distinguish them: only a genuinely
    // bodyless request may select unconditional legacy deletion.
    const bodyWasSupplied = Number(req.headers['content-length']) > 0
      || req.headers['transfer-encoding'] !== undefined;
    const raw = await readJsonBody<unknown>(req);
    if (raw === null && bodyWasSupplied) {
      sendJson(res, 400, { error: 'DELETE watch body must be a non-null JSON object', code: ErrorCode.INVALID_REQUEST });
      return;
    }
    if (raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
      sendJson(res, 400, { error: 'DELETE watch body must be an object', code: ErrorCode.INVALID_REQUEST });
      return;
    }
    const body = (raw ?? {}) as DeleteWatchRequest;
    if (Object.prototype.hasOwnProperty.call(body, 'expectedGeneration')
      && (typeof body.expectedGeneration !== 'string' || body.expectedGeneration.length === 0 || body.expectedGeneration.length > 200)) {
      sendJson(res, 400, { error: 'expectedGeneration must be a non-empty string up to 200 characters', code: ErrorCode.INVALID_REQUEST });
      return;
    }
    try {
      const result = await watchManager.deleteWithPrecondition(sessionId, body.expectedGeneration);
      if (!result.deleted) {
        sendJson(res, 404, { error: 'No watch registered for this session', code: ErrorCode.WATCH_NOT_FOUND });
        return;
      }
      sendJson(res, 200, { success: true, watchId: result.watchId, generation: result.generation });
    } catch (err) {
      if (err instanceof WatchGenerationMismatchError) {
        sendJson(res, 409, {
          error: err.message,
          code: ErrorCode.WATCH_GENERATION_MISMATCH,
          expectedGeneration: err.expectedGeneration,
          currentGeneration: err.currentGeneration,
          watchId: err.watchId,
        });
        return;
      }
      throw err;
    }
  }

  /** Opaque resumable cursor: base64url JSON map of {sessionId: lastIndex}. */
  function encodeWatchCursor(map: Record<string, number>): string {
    return Buffer.from(JSON.stringify(map), 'utf8').toString('base64url');
  }

  function decodeWatchCursor(cursor: string): Record<string, number> {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('cursor must be a cursor object previously returned by this endpoint');
    }
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isInteger(value) && value >= 0) out[key] = value;
    }
    return out;
  }

  /**
   * Round-2 §3 (contract 1.26.0): long-poll wait over one or many watches.
   *
   * GET /api/v1/watches/wait?ids=w1,w2[&timeout=<ms>][&cursor=<opaque>]
   *
   * Blocks until at least one named watch records a firing the caller has not
   * seen (per the resume `cursor`), then returns only the new firings plus a
   * nextCursor; 204 on timeout. Condition evaluation stays entirely server-side
   * — delivery to whatever called this is that caller's own business. Mirrors
   * the /sessions/:id/wait long-poll contract, extended from session status to
   * watch conditions and from one subject to several.
   */
  async function handleWatchesWait(
    req: IncomingMessage,
    res: ServerResponse,
    query: URLSearchParams,
  ): Promise<void> {
    await watchManager.init();

    const idsRaw = query.get('ids') ?? '';
    const ids = [...new Set(idsRaw.split(',').map((id) => id.trim()).filter(Boolean))];
    if (ids.length === 0) {
      sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'ids query parameter is required and must name at least one watch (watch-<sessionId> or bare sessionId)'));
      return;
    }

    let timeoutMs = 60_000;
    if (query.has('timeout')) {
      const parsedTimeout = parseInt(query.get('timeout') || '', 10);
      if (!Number.isFinite(parsedTimeout) || parsedTimeout < 0) {
        sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'timeout must be a non-negative integer of milliseconds'));
        return;
      }
      timeoutMs = Math.min(parsedTimeout, 300_000);
    }

    // Parameter validation precedes existence checks so a malformed cursor is
    // reported as such regardless of whether the named watches happen to exist.
    let cursorMap: Record<string, number> = {};
    if (query.has('cursor')) {
      try {
        cursorMap = decodeWatchCursor(query.get('cursor') || '');
      } catch {
        sendJson(res, 400, enrichedErrorBody(ErrorCode.INVALID_REQUEST, 'cursor must be an opaque cursor previously returned by this endpoint'));
        return;
      }
    }

    // Resolve ids up-front. Ids are all-or-nothing so a typo cannot silently
    // narrow a fan-in wait to a subset of children.
    const sessionIds: string[] = [];
    for (const id of ids) {
      const sessionId = id.startsWith('watch-') ? id.slice('watch-'.length) : id;
      if (!watchManager.get(sessionId)) {
        sendJson(res, 404, enrichedErrorBody(ErrorCode.WATCH_NOT_FOUND, `No watch found for: ${id}`));
        return;
      }
      sessionIds.push(sessionId);
    }

    const start = Date.now();
    let settled = false;
    const stopPolling = (): void => { settled = true; };
    req.on('aborted', stopPolling);
    req.on('error', stopPolling);
    res.on?.('close', stopPolling);

    /** Collect firings beyond each watch's cursor index; null when nothing new. */
    const collectNewFirings = (): Array<{ watchId: string; sessionId: string; runtime: string; firings: unknown[]; firingCount: number }> | null => {
      const results: Array<{ watchId: string; sessionId: string; runtime: string; firings: unknown[]; firingCount: number }> = [];
      for (const sessionId of sessionIds) {
        const watch = watchManager.get(sessionId);
        if (!watch) continue; // deleted mid-wait: contributes nothing new
        const sinceIndex = Math.min(cursorMap[sessionId] ?? 0, watch.firings.length);
        if (watch.firings.length > sinceIndex) {
          results.push({
            watchId: watch.watchId,
            sessionId: watch.sessionId,
            runtime: watch.runtime,
            firings: watch.firings.slice(sinceIndex),
            firingCount: watch.firings.length,
          });
        }
      }
      return results.length > 0 ? results : null;
    };

    const respondWithFirings = (results: NonNullable<ReturnType<typeof collectNewFirings>>): void => {
      const nextCursorMap: Record<string, number> = {};
      for (const result of results) nextCursorMap[result.sessionId] = result.firingCount;
      sendJson(res, 200, {
        fired: true,
        waitedMs: Date.now() - start,
        watches: results,
        nextCursor: encodeWatchCursor(nextCursorMap),
      });
    };

    // At-least-once-resumable: with no cursor, anything already in the ledger
    // is returned immediately rather than skipped.
    const immediate = collectNewFirings();
    if (immediate) {
      respondWithFirings(immediate);
      return;
    }

    while (!settled) {
      const elapsed = Date.now() - start;
      if (elapsed >= timeoutMs) {
        try { res.writeHead(204); } catch { /* client already gone */ }
        try { res.end(); } catch { /* already closed */ }
        return;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(500, timeoutMs - elapsed)));
      const fresh = settled ? null : collectNewFirings();
      if (!settled && fresh) {
        respondWithFirings(fresh);
        return;
      }
    }
  }

  async function handleCapacity(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    await runReceipts.init();
    sendJson(res, 200, {
      ...admission.snapshot(),
      stalledRuns: runReceipts.getStalledRunCount(),
      quarantinedRuns: runReceipts.getQuarantinedCount(),
      // L1 (contract 1.59.0): age in ms of the oldest quarantined admission
      // lease — absent when nothing is quarantined. Makes quarantined capacity
      // debt observable (the 2026-10-03 incident held 10 phantom turns for
      // hours with no restart-visible signal beyond the bare count).
      quarantinedOldestAgeMs: runReceipts.getQuarantinedOldestAgeMs(),
      oldestActiveRunStartedAt: runReceipts.getOldestActiveRunStartedAt(),
      control: { inFlight: controlLane.inFlight, queued: controlLane.queued },
      disposalLane: { inFlight: disposalLane.inFlight, queued: disposalLane.queued },
      disposalOwners: disposal.getCounts(),
      // Contract 1.61.0: per Claude SDK profile cap and current use.
      claudeProfiles: typeof claudeService.getProfileCapacities === 'function' ? claudeService.getProfileCapacities() : [],
    });
  }

  const wrapControl = <A extends unknown[]>(h: (...a: A) => Promise<void>) =>
    async (...a: A): Promise<void> => {
      const res = a[1] as ServerResponse;
      // Emergency floor: control bypasses execution admission, but at the critical
      // memory floor (controlAvailable=false) even control is refused to preserve
      // the process. Below that, control stays available under P2/P3 saturation.
      if (!admission.snapshot().controlAvailable) {
        try { sendJson(res, 503, { error: 'Control unavailable at critical memory', code: 'CONTROL_CRITICAL', retryAfterSeconds: 2 }); } catch { /* response closed */ }
        return;
      }
      let slot: { release: () => void };
      try {
        slot = await controlLane.acquire();
      } catch (err) {
        if (err instanceof ControlLaneFullError) {
          // Control flood: fail fast with Retry-After rather than growing the queue.
          try {
            res.setHeader('Retry-After', '2');
            sendJson(res, 503, { error: 'Control lane saturated; retry shortly', code: 'CONTROL_LANE_FULL', retryAfterSeconds: 2 });
          } catch { /* response already closed */ }
          return;
        }
        throw err;
      }
      try { await h(...a); } finally { slot.release(); }
    };

  /**
   * B2: memory-freeing operations — session disposal (DELETE, on its own
   * disposal lane) and abort (stopping a running turn, on the control lane).
   * Like wrapControl but exempt from the critical-memory floor: refusing them
   * at critical memory refuses the operations that free it (R1). They never
   * consult execution admission, so heap pressure, event-loop lag and draining
   * cannot refuse them either.
   */
  const wrapMemoryRelief = <A extends unknown[]>(lane: BoundedControlLane, h: (...a: A) => Promise<void>) =>
    async (...a: A): Promise<void> => {
      const res = a[1] as ServerResponse;
      let slot: { release: () => void };
      try {
        slot = await lane.acquire();
      } catch (err) {
        if (err instanceof ControlLaneFullError) {
          try {
            res.setHeader('Retry-After', '2');
            sendJson(res, 503, { error: 'Control lane saturated; retry shortly', code: 'CONTROL_LANE_FULL', retryAfterSeconds: 2 });
          } catch { /* response already closed */ }
          return;
        }
        throw err;
      }
      try { await h(...a); } finally { slot.release(); }
    };

  return {
    ready,
    shutdown,
    controlLane,
    disposalLane,
    disposal,
    broker,
    reapplyRetentionForSession: (sessionId: string) => pinExpiry?.reapplyForSession(sessionId) ?? Promise.resolve(),
    handleCreateSession,
    handleListSessions,
    handleListNativeSessions,
    handleGetSession,
    handleGetSessionInfo,
    handleGetSessionEvidence: wrapControl(handleGetSessionEvidence),
    handleGetRunReceipt: wrapControl(handleGetRunReceipt),
    handleGetSessionHistory: wrapControl(handleGetSessionHistory),
    handleDeleteSession: wrapMemoryRelief(disposalLane, handleDeleteSession),
    handleSendPrompt,
    handleGetSessionGoal,
    handleSessionGoalControl: wrapControl(handleSessionGoalControl),
    handleAbort: wrapMemoryRelief(controlLane, handleAbort),
    handleSessionControl: wrapControl(handleSessionControl),
    handleRespondApproval: wrapControl(handleRespondApproval),
    // Contract 1.40.0: session adoption (P1 control-lane bounded).
    handleAdoptSession: wrapControl(handleAdoptSession),
    handleAdoptNativeSession: wrapControl(handleAdoptNativeSession),
    // Contract 1.65.0 (command-centre step 1k): archive lifecycle.
    handleArchiveSession: wrapControl(handleArchiveSession),
    handleUnarchiveSession: wrapControl(handleUnarchiveSession),
    // Orchestration endpoints
    handleSessionEvents,
    handleSessionWait,
    handleSessionTranscript,
    handleSessionTransfer,
    handleBatchCreate,
    handleBatchPrompt,
    handleAggregateUsage,
    handleListPendingApprovals,
    // Watch endpoints
    handleRegisterWatch,
    handleGetWatch,
    handleDeleteWatch,
    handleWatchesWait,
    handleCapacity,
  };
}

function parseVerbosityHeader(header: string | undefined): Verbosity | undefined {
  if (!header) return undefined;
  const v = header.toLowerCase().trim();
  if (v === 'answers' || v === 'tasks' || v === 'full') {
    return v;
  }
  return undefined;
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}
