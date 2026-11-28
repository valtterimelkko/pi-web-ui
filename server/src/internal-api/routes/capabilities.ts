/**
 * Internal API: Capabilities Route
 *
 * Reports runtime/backend feature availability so automation clients can
 * decide which live-validation scenarios are meaningful on the current host.
 */

import type { IncomingMessage, ServerResponse } from 'http';
import { INTERNAL_API_CLAUDE_BACKEND } from '../../claude/claude-backend-policy.js';
import { getInternalApiContractInfo, SSE_EVENT_TYPES, type CapabilitiesResponse } from '../types.js';
import type { ClaudeService } from '../../claude/claude-service.js';
import type { OpenCodeService } from '../../opencode/opencode-service.js';
import type { AntigravityService } from '../../antigravity/antigravity-service.js';
import type { DevinService } from '../../devin/devin-service.js';
import { config } from '../../config.js';
import type { CommandCodeService } from '../../command-code/command-code-service.js';
import {
  PI_WEB_UI_SESSION_ID_ENV,
  PI_WEB_UI_SESSION_ORIGIN_ENV,
  PI_WEB_UI_PARENT_SESSION_ID_ENV,
  PI_WEB_UI_AGENT_OS_CAPTURE_ENV,
} from '../../session-env-identity.js';
import { FINAL_TEXT_MAX_CHARS } from '../run-receipts/final-text.js';
import {
  COMPLETION_BLOCK_MAX_CHARS,
  COMPLETION_FENCE_INFO,
  COMPLETION_PARSE_WINDOW_CHARS,
  COMPLETION_SCHEMA_NAME,
} from '../completion/completion-schema.js';
import { DEADLINE_MIN_SECONDS, DEADLINE_MAX_SECONDS } from '../watch/condition-evaluator.js';
import { NOTIFICATION_ACTION_HANDLER_TIMEOUT_MS } from '../../notifications/action-handlers.js';
import { NOTIFICATION_ACTION_LIMITS } from '../../notifications/types.js';

export interface CapabilitiesRoutesDeps {
  claudeService: ClaudeService;
  opencodeService: OpenCodeService;
  antigravityService: AntigravityService;
  devinService?: DevinService;
  commandCodeService?: CommandCodeService;
  blockedPiProviders?: readonly string[];
  /** Contract 1.66.0: registered notification action handler names (CHANNEL.md §7). */
  notificationActionHandlers?: readonly string[];
}

export function createCapabilitiesRoutes(deps: CapabilitiesRoutesDeps) {
  const { claudeService, opencodeService, antigravityService, devinService, commandCodeService } = deps;
  const blockedPiProviders = [...(deps.blockedPiProviders ?? config.internalApiBlockedPiProviders)];
  const notificationActionHandlers = [...(deps.notificationActionHandlers ?? [])];

  async function handleGetCapabilities(
    _req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    await commandCodeService?.init?.();
    const [claudeAvailable, claudeBackendMode, opencodeAvailable, antigravityAvailable] = await Promise.all([
      claudeService.isAvailable().catch(() => false),
      claudeService.getBackendMode().catch(() => 'direct' as const),
      opencodeService.isAvailable().catch(() => false),
      antigravityService.isAvailable().catch(() => false),
    ]);
    // Devin is feature-gated (DEVIN_ENABLED, off by default): a disabled gate
    // answers enabled:false/available:false without probing the binary.
    const devinEnabled = Boolean(devinService) && config.devinEnabled;
    const devinAvailable = devinEnabled && devinService
      ? await devinService.isAvailable().catch(() => false)
      : false;
    // Operator enablement is distinct from installed/healthy availability.
    // A disabled-but-installed runtime is advertised as unavailable and its
    // new work is refused rather than silently substituted.
    const opencodeEnabled = opencodeService.isEnabled();
    const commandCodeEnabled = Boolean(commandCodeService?.isEnabled());
    const commandCodeAvailable = commandCodeEnabled && Boolean(commandCodeService?.isAvailable());
    const commandCodeModels = commandCodeEnabled ? (commandCodeService?.getModels?.() ?? []) : [];
    const commandCodeSupportsEffort = commandCodeModels.some((model) => model.effortLevels.length > 0);

    const body: CapabilitiesResponse = {
      status: 'ok',
      contract: getInternalApiContractInfo(),
      features: {
        retentionLeases: true,
        durableRetention: true,
        residentRetention: true,
        executionAdmission: true,
        runLivenessEvidence: true,
        sessionRecoveryEvidence: true,
        supportsEventPayloadBudget: true,
        capacityEndpoint: '/api/v1/capacity',
        // Contract 1.34.0: child-orchestration surfacing (background subagents,
        // Internal-API children, watch lifecycle). Events are additive normalized
        // types on the broker/SSE stream; see docs/INTERNAL-API-CONTRACT.md.
        childSurfacing: true,
        childSurfacingEvents: [
          SSE_EVENT_TYPES.BACKGROUND_CHILD_STATE,
          SSE_EVENT_TYPES.CHILD_DISPATCHED,
          SSE_EVENT_TYPES.CHILD_TURN_ENDED,
          SSE_EVENT_TYPES.WATCH_REGISTERED,
          SSE_EVENT_TYPES.WATCH_FIRED,
        ],
        childParentHeader: 'X-Parent-Session',
        watchGenerationPreconditions: {
          generationField: 'generation',
          registerField: 'expectedGeneration',
          deleteBodyField: 'expectedGeneration',
        },
        piProviderPolicy: { blockedProviders: blockedPiProviders },
        claudeBackendPolicy: { allowedBackends: [INTERNAL_API_CLAUDE_BACKEND] },
        // Contract 1.47.0: four additive orchestration capabilities.
        sessionEnvIdentity: {
          variables: {
            sessionId: PI_WEB_UI_SESSION_ID_ENV,
            origin: PI_WEB_UI_SESSION_ORIGIN_ENV,
            parentSessionId: PI_WEB_UI_PARENT_SESSION_ID_ENV,
          },
          runtimes: ['claude', 'antigravity', 'commandcode'],
        },
        runReceiptFinalText: { field: 'finalText', truncatedField: 'finalTextTruncated', maxChars: FINAL_TEXT_MAX_CHARS },
        // C3a (contract 1.58.0): child completion block — schema constants so the
        // C1 contract snapshot and clients can carry the dispatch template.
        runCompletionBlock: {
          schema: COMPLETION_SCHEMA_NAME,
          fenceInfo: COMPLETION_FENCE_INFO,
          receiptFields: { block: 'completion', error: 'completionError' },
          sessionSurfaceField: 'latestCompletion',
          maxBlockChars: COMPLETION_BLOCK_MAX_CHARS,
          parseWindowChars: COMPLETION_PARSE_WINDOW_CHARS,
        },
        watchDeadlineCondition: {
          conditionType: 'deadline',
          field: 'afterSeconds',
          minSeconds: DEADLINE_MIN_SECONDS,
          maxSeconds: DEADLINE_MAX_SECONDS,
        },
        watchFireIfSettled: { registerField: 'fireIfSettled', eventTypes: ['agent_end', 'goal_end'] },
        // Contract 1.66.0 (CHANNEL.md §7): notification actions — tappable
        // approve/reject buttons with a server-registered handler.
        notificationActions: {
          maxActions: NOTIFICATION_ACTION_LIMITS.maxActions,
          actionIdMaxLength: NOTIFICATION_ACTION_LIMITS.actionIdMaxLength,
          actionLabelMaxLength: NOTIFICATION_ACTION_LIMITS.actionLabelMaxLength,
          actionRefMaxLength: NOTIFICATION_ACTION_LIMITS.actionRefMaxLength,
          handlerTimeoutMs: NOTIFICATION_ACTION_HANDLER_TIMEOUT_MS,
          handlers: notificationActionHandlers,
        },
        sessionAgentOsCapture: {
          createField: 'agentOsCapture',
          values: ['enabled', 'disabled'],
          env: PI_WEB_UI_AGENT_OS_CAPTURE_ENV,
        },
        // Contract 1.63.0 (step 1i.2 B): a caller may name a parent that is not
        // a Pi Web UI session (e.g. a native Claude Code session id) by marking
        // the body parentSessionId native; it is persisted and surfaced as
        // parentSource "declared" without registry resolution.
        nativeParentLinkage: {
          parentKind: 'native',
          parentSource: 'declared',
          surfaces: ['POST /sessions', 'POST /sessions/batch', 'POST /sessions/:id/adopt', 'POST /sessions/:id/control'],
        },
        // Contract 1.64.0 (census Q1): the runtime-native session id surfaced
        // additively on the sessions list and detail — an exact join token for
        // supervisors pairing registry sessions with process/transcript rows
        // (previously heuristics: folder + start time).
        nativeSessionIds: {
          field: 'nativeSessionId',
          surfaces: ['GET /sessions', 'GET /sessions/:id', 'GET /sessions/:id/info'],
          runtimes: ['claude', 'antigravity', 'opencode', 'commandcode', 'pi (detail, when resident)'],
          registryFields: ['nativeSessionId', 'claudeSessionId (resume target)', 'antigravityConversationId', 'opencodeSessionId', 'commandCodeNativeSessionId'],
        },
        // Contract 1.65.0 (command-centre step 1k): the session class, recorded
        // once at creation. Only "validation" is storable (caller-declared, or
        // derived from this server's validation marker); "child" is never
        // stored — readers derive it from parentSessionId. Absent = not
        // validation.
        sessionClass: {
          field: 'sessionClass',
          values: ['validation'],
          createSurfaces: ['POST /sessions', 'POST /sessions/batch', 'POST /sessions/adopt-native'],
          echoSurfaces: ['create/batch/adopt-native responses', 'GET /sessions', 'GET /sessions/:id', 'GET /sessions/native'],
          derivation: 'caller-declared "validation" OR PI_WEB_UI_VALIDATION_MODE=true on this server',
          immutable: true,
        },
        // Contract 1.65.0 (command-centre step 1k): archive lifecycle over the
        // same prefs-lock + LWW store the browser route writes; the sessions
        // list's existing `archived` flag reflects it.
        sessionArchive: {
          endpoints: ['POST /sessions/:id/archive', 'POST /sessions/:id/unarchive'],
          guards: {
            pinned: '409 SESSION_PINNED (web-UI prefs pin or a live Internal API pin/retention lease)',
            liveTurn: '409 SESSION_BUSY',
          },
          idempotent: true,
          body: { updatedAt: 'optional epoch-ms, last-writer-wins (a stale unarchive changes nothing)' },
        },
      },
      runtimes: {
        pi: {
          available: true,
          enabled: true,
          backendMode: 'native',
          supportsFollowUp: true,
          followUpSemantics: 'queue_while_busy',
          supportsSteer: true,
          supportsSteerWhileBusy: true,
          supportsModelSwitch: true,
          supportsThinkingLevel: true,
          supportsPinning: true,
          supportsReplayHistory: false,
          supportsApprovals: false,
          supportsHeartbeat: false,
          supportsInteractiveQuestions: false,
          supportsStructuredQuestionResponse: false,
          // Contract 1.27.0: goal function over the Internal API.
          supportsGoal: true,
          goalControls: ['start', 'pause', 'resume', 'clear'],
        },
        claude: {
          available: claudeAvailable,
          enabled: true,
          backendMode: claudeBackendMode,
          supportsFollowUp: true,
          followUpSemantics: 'new_turn',
          // Contract 1.29.0: mid-run steer exists on the SDK backend's
          // streaming-input channel; channel and direct-CLI backends cannot
          // accept steers.
          supportsSteer: claudeBackendMode === 'sdk',
          supportsSteerWhileBusy: claudeBackendMode === 'sdk',
          supportsModelSwitch: true,
          supportsThinkingLevel: true,
          supportsPinning: true,
          supportsReplayHistory: true,
          supportsApprovals: claudeBackendMode === 'channel',
          supportsHeartbeat: claudeBackendMode === 'channel',
          supportsInteractiveQuestions: claudeBackendMode === 'sdk',
          supportsStructuredQuestionResponse: claudeBackendMode === 'sdk',
          // Contract 1.27.0: native `/goal` works wherever the local CLI runs
          // (direct and SDK subscription); only the channel backend cannot.
          supportsGoal: claudeBackendMode !== 'channel',
          goalControls: claudeBackendMode !== 'channel' ? ['start', 'pause', 'resume', 'clear'] : [],
        },
        opencode: {
          available: opencodeEnabled && opencodeAvailable,
          enabled: opencodeEnabled,
          backendMode: 'server',
          supportsFollowUp: true,
          followUpSemantics: 'new_turn',
          supportsSteer: false,
          supportsSteerWhileBusy: false,
          supportsModelSwitch: true,
          supportsThinkingLevel: true,
          supportsPinning: true,
          supportsReplayHistory: true,
          supportsApprovals: true,
          supportsHeartbeat: false,
          supportsInteractiveQuestions: false,
          supportsStructuredQuestionResponse: false,
        },
        antigravity: (() => {
          // agy 1.1.27 stream-json persistent process (the only mode since the
          // JSON stream integration; mocks without getBackendMode stay legacy).
          const backendMode = typeof antigravityService.getBackendMode === 'function'
            ? antigravityService.getBackendMode()
            : 'subprocess';
          const stream = backendMode === 'stream-json';
          return {
            available: antigravityAvailable,
            enabled: true,
            backendMode,
            supportsFollowUp: true,
            // Stream mode: a mid-turn write queues natively inside the agy
            // process (live-validated). Legacy mode: idle-promoted new turn.
            followUpSemantics: stream ? 'queue_while_busy' as const : 'new_turn' as const,
            // No mid-run join exists in the agy stdin protocol (live-validated:
            // signals kill the whole session process, so no interrupt-steer).
            supportsSteer: false,
            supportsSteerWhileBusy: false,
            supportsModelSwitch: true,
            // Thinking level = gemini slug sibling swap (live-validated effort
            // conflict semantics); level axis exposed per model via /models.
            supportsThinkingLevel: stream,
            supportsPinning: true,
            supportsReplayHistory: true,
            supportsApprovals: false,
            // Contract 1.38.0: server-side goal manager; queueing (stream mode)
            // is the transport for its continuation turns.
            supportsGoal: stream,
            goalControls: stream ? ['start', 'pause', 'resume', 'clear'] : [],
            // Real step events stream during turns; the synthetic heartbeat
            // only exists for the legacy batch subprocess path.
            supportsHeartbeat: !stream,
            supportsInteractiveQuestions: false,
            supportsStructuredQuestionResponse: false,
          };
        })(),
        devin: {
          available: devinAvailable,
          enabled: devinEnabled,
          backendMode: 'acp' as const,
          supportsFollowUp: true,
          // FIFO server-side queue drained between turns (brief design point 7).
          followUpSemantics: 'queue_while_busy' as const,
          // No mid-run join in the ACP protocol; steer refused honestly.
          supportsSteer: false,
          supportsSteerWhileBusy: false,
          // Model via session/set_config_option; sibling-level swap for levels.
          supportsModelSwitch: true,
          supportsThinkingLevel: true,
          supportsPinning: true,
          supportsReplayHistory: true,
          supportsApprovals: false,
          // Contract 1.68.0: the antigravity server-owned goal manager, mirrored
          // with Devin names (control records under the devin session dir, a
          // turn-driven sweeper, goal_state/goal_end on the broker).
          supportsGoal: true,
          goalControls: ['start', 'pause', 'resume', 'clear'],
          supportsHeartbeat: false,
          supportsInteractiveQuestions: false,
          supportsStructuredQuestionResponse: false,
        },
        commandcode: {
          available: commandCodeEnabled && commandCodeAvailable,
          enabled: commandCodeEnabled,
          backendMode: 'subprocess',
          supportsFollowUp: true,
          followUpSemantics: 'new_turn',
          supportsSteer: false,
          supportsSteerWhileBusy: false,
          supportsModelSwitch: false,
          supportsThinkingLevel: false,
          supportsEffort: commandCodeSupportsEffort,
          // Contract 1.27.0: goals arrive via the server-owned goal-runner mod;
          // capability follows actual provisioning/availability, not the gate alone.
          supportsGoal: commandCodeEnabled && commandCodeAvailable && Boolean(commandCodeService?.isGoalReady?.()),
          goalControls: commandCodeEnabled && commandCodeAvailable && Boolean(commandCodeService?.isGoalReady?.())
            ? ['start', 'pause', 'resume', 'clear']
            : [],
          modelCatalogue: commandCodeModels.map((model) => ({
            id: model.id,
          })),
          effortCapabilities: Object.fromEntries(
            commandCodeModels
              .filter((model) => model.effortLevels.length > 0)
              .map((model) => [model.id, {
                supportsEffort: true,
                effortLevels: [...model.effortLevels],
                ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
              }]),
          ),
          supportsPinning: true,
          supportsReplayHistory: true,
          supportsApprovals: false,
          supportsHeartbeat: false,
          supportsInteractiveQuestions: false,
          supportsStructuredQuestionResponse: false,
        },
      },
    };

    // Expose Claude profiles as extra metadata (non-secret fields only).
    // Added at the top level so automation clients can discover them.
    const claudeProfiles = claudeService.getProfiles();
    if (claudeProfiles.length > 0) {
      (body as CapabilitiesResponse & { claudeProfiles?: unknown }).claudeProfiles = claudeProfiles.map((p) => ({
        id: p.id,
        label: p.label,
        backend: p.backend,
        launcherType: p.launcherType,
        model: p.model,
        // Contract 1.25.0: the documented selection predicate reads `claudeModel`.
        // Emit it alongside `model` so both discovery surfaces agree.
        claudeModel: p.model,
        // Contract 1.72.0: GLM/Z.ai Claude profiles are retired; a Claude
        // profile is always served by the native Anthropic subscription.
        provider: 'anthropic',
        enabled: p.enabled,
      }));
    }

    sendJson(res, 200, body);
  }

  return { handleGetCapabilities };
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}
