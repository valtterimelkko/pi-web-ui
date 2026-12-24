/**
 * Internal API: Batch helpers
 *
 * Shared session-creation logic used by both POST /sessions and
 * POST /sessions/batch. Extracted so the batch endpoint can create
 * multiple sessions in parallel without duplicating the per-runtime
 * switch statement.
 */

import type { ClaudeService } from '../../claude/claude-service.js';
import type { OpenCodeService } from '../../opencode/opencode-service.js';
import type { AntigravityService } from '../../antigravity/antigravity-service.js';
import type { MultiSessionManager } from '../../pi/multi-session-manager.js';
import type { SessionRegistryManager } from '../../session-registry.js';
import type { PiService } from '../../pi/pi-service.js';
import type { CommandCodeService } from '../../command-code/command-code-service.js';
import type { DevinService } from '../../devin/devin-service.js';
import type { CommandCodeEffort } from '../../command-code/command-code-model-catalog.js';
import type { BatchCreateEntry, SessionRuntime } from '../types.js';
import { unlink } from 'fs/promises';
import { archiveSessionPathBeforeDelete } from '../../session-archive.js';
import { config } from '../../config.js';
import { ErrorCode } from '../error-codes.js';
import { resolveDevinCreateModel, type DevinModelEntry } from '../../devin/devin-models.js';
import {
  assertPiModelAllowed,
  assertResolvedPiModelAllowed,
  PiProviderNotAllowedError,
} from '../pi-provider-policy.js';
import { ClaudeBackendNotAllowedError } from '../../claude/claude-backend-policy.js';
import { ClaudeModelNotRecognisedError } from '../../claude/claude-models.js';

/** A runtime-level error with a stable contract code, thrown from batch
 * creation so the batch result surfaces the contracted code (e.g.
 * RUNTIME_UNAVAILABLE) rather than a generic SESSION_CREATE_FAILED. */
export class RuntimeOpError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'RuntimeOpError';
  }
}

export interface BatchCreateDeps {
  claudeService: ClaudeService;
  opencodeService: OpenCodeService;
  antigravityService: AntigravityService;
  multiSessionManager: MultiSessionManager;
  sessionRegistry: SessionRegistryManager;
  piService: PiService;
  internalClientId: string;
  cleanupRejectedSession(sessionId: string): Promise<void>;
  blockedPiProviders?: readonly string[];
  commandCodeService?: CommandCodeService;
  devinService?: DevinService;
}

export interface CreatedSession {
  sessionId: string;
  sessionPath: string;
  runtime: SessionRuntime;
  model?: string;
  modelSelector?: string;
  executionInstanceId?: string;
  effort?: CommandCodeEffort;
  defaultEffort?: CommandCodeEffort;
  effortCapabilityHash?: string;
  /** Lane D3 (devin only): the model has no level axis, so a requested
   *  thinkingLevel could not apply — surfaced honestly, never substituted. */
  thinkingLevelNote?: string;
  cwd: string;
}

export async function createOneSession(params: {
  entry: BatchCreateEntry;
  deps: BatchCreateDeps;
}): Promise<CreatedSession> {
  const { entry, deps } = params;
  const runtime: SessionRuntime = entry.runtime;
  const cwd = entry.cwd || config.validationDefaultCwd;

  switch (runtime) {
    case 'commandcode': {
      if (!deps.commandCodeService) throw new RuntimeOpError(ErrorCode.RUNTIME_UNAVAILABLE, 'Command Code runtime is not configured');
      // Batch creation can be exercised directly by focused route users as
      // well as through the booted server. Initialise discovery here so the
      // catalogue gate is never evaluated in its default pre-discovery state.
      await deps.commandCodeService.init();
      if (!deps.commandCodeService.isEnabled() || !deps.commandCodeService.isAvailable()) throw new RuntimeOpError(ErrorCode.RUNTIME_UNAVAILABLE, 'Command Code runtime is disabled or unavailable');
      if (!entry.model) throw new RuntimeOpError(ErrorCode.INVALID_REQUEST, 'Command Code requires a model id');
      const created = await deps.commandCodeService.createSession({
        cwd,
        model: entry.model,
        effort: entry.effort,
      });
      return { sessionId: created.sessionId, sessionPath: created.sessionId, runtime: 'commandcode', model: created.modelSelector, modelSelector: created.modelSelector, executionInstanceId: created.executionInstanceId, effort: created.effort, defaultEffort: created.defaultEffort, cwd: created.cwd };
    }

    case 'claude': {
      if (!(await deps.claudeService.isAvailable())) {
        throw new Error('Claude runtime is not available');
      }
      const requestedModel = entry.model || 'sonnet';
      const profileId = requestedModel.startsWith('profile:')
        ? requestedModel.slice('profile:'.length)
        : undefined;
      const model = profileId !== undefined ? 'sonnet' : requestedModel;
      let sessionId: string;
      try {
        ({ sessionId } = await deps.claudeService.createSession(cwd, model, entry.thinkingLevel, profileId, { requireBackend: 'sdk-subscription' }));
      } catch (error) {
        if (error instanceof ClaudeBackendNotAllowedError || error instanceof ClaudeModelNotRecognisedError) throw new RuntimeOpError(error.code, error.message);
        throw error;
      }
      // Contract 1.46.0: only an SDK-bound Claude session may be returned.
      const resolved = await deps.sessionRegistry.get(sessionId);
      const createdBackend = resolved ? deps.claudeService.executionBackend(resolved) : 'direct';
      if (createdBackend !== 'sdk-subscription') {
        await deps.cleanupRejectedSession(sessionId);
        throw new RuntimeOpError(ErrorCode.CLAUDE_BACKEND_NOT_ALLOWED, new ClaudeBackendNotAllowedError(createdBackend, 'created session did not bind to the SDK backend').message);
      }
      if (profileId !== undefined) {
        if (!resolved
          || resolved.sdkType !== 'claude'
          || resolved.claudeProfileId !== profileId
          || !resolved.claudeProfileBackend
          || !resolved.claudeProviderId) {
          await deps.cleanupRejectedSession(sessionId);
          throw new Error(`Explicit Claude profile '${profileId}' did not resolve to the requested concrete session binding.`);
        }
      }
      return {
        sessionId,
        sessionPath: sessionId,
        runtime: 'claude',
        model: requestedModel,
        ...(profileId !== undefined ? { modelSelector: requestedModel, executionInstanceId: profileId } : {}),
        cwd,
      };
    }

    case 'opencode': {
      if (!deps.opencodeService.isEnabled()) {
        throw new RuntimeOpError(ErrorCode.RUNTIME_UNAVAILABLE, 'OpenCode runtime is disabled (OPENCODE_ENABLED=false)');
      }
      if (!(await deps.opencodeService.isAvailable())) {
        throw new RuntimeOpError(ErrorCode.RUNTIME_UNAVAILABLE, 'OpenCode runtime is not available');
      }
      const { sessionId } = await deps.opencodeService.createSession(cwd);
      if (entry.model) {
        await deps.opencodeService.setModel?.(sessionId, entry.model).catch(() => { /* non-fatal */ });
      }
      if (entry.thinkingLevel) {
        await deps.opencodeService.setThinkingLevel(sessionId, entry.thinkingLevel);
      }
      return { sessionId, sessionPath: sessionId, runtime: 'opencode', model: entry.model, cwd };
    }

    case 'antigravity': {
      if (!(await deps.antigravityService.isAvailable())) {
        throw new Error('Antigravity runtime is not available');
      }
      const { sessionId } = await deps.antigravityService.createSession(cwd, entry.model);
      return { sessionId, sessionPath: sessionId, runtime: 'antigravity', model: entry.model, cwd };
    }

    case 'devin': {
      if (!deps.devinService) throw new RuntimeOpError(ErrorCode.RUNTIME_UNAVAILABLE, 'Devin runtime is not configured');
      if (!(await deps.devinService.isAvailable())) {
        throw new RuntimeOpError(ErrorCode.RUNTIME_UNAVAILABLE, 'Devin runtime is disabled or unavailable');
      }
      // Lane D3: batch entries resolve model+level exactly like single create
      // (sibling swap; family id accepted; unavailable level = 400-code item
      // error; axis-less model unchanged with a thinkingLevelNote).
      const devinCatalogue = ((await deps.devinService.getAvailableModels?.().catch(() => [])) ?? []) as DevinModelEntry[];
      const devinResolution = resolveDevinCreateModel(entry.model, entry.thinkingLevel, devinCatalogue, config.devinDefaultModel);
      if (!devinResolution.ok) throw new RuntimeOpError(ErrorCode.INVALID_REQUEST, devinResolution.reason);
      const { sessionId } = await deps.devinService.createSession(cwd, devinResolution.modelId);
      return {
        sessionId,
        sessionPath: sessionId,
        runtime: 'devin',
        model: devinResolution.modelId,
        cwd,
        ...(devinResolution.noLevelAxis
          ? { thinkingLevelNote: `model '${devinResolution.modelId}' has no thinking-level axis; created unchanged (requested level '${entry.thinkingLevel}' is not applicable)` }
          : {}),
      };
    }

    case 'pi': {
      try {
        assertPiModelAllowed(entry.model, deps.blockedPiProviders ?? config.internalApiBlockedPiProviders);
      } catch (error) {
        if (error instanceof PiProviderNotAllowedError) {
          throw new RuntimeOpError(error.code, error.message);
        }
        throw error;
      }
      const status = await deps.multiSessionManager.createAndSubscribe(deps.internalClientId, cwd);
      await deps.sessionRegistry.upsert({
        id: status.sessionId,
        sdkType: 'pi',
        path: status.sessionPath,
        cwd,
        firstMessage: '',
        messageCount: 0,
        status: 'idle',
      });
      if (entry.model) {
        // Defect 9 (Part 3): a rejected setModel used to be swallowed, leaving
        // the session on its default model while the create response echoed the
        // requested selector (bare 'gpt-5.6-sol' → response said Sol, session
        // stayed Luna). Fail loudly and clean up the half-created session,
        // exactly like the blocked-provider path below.
        try {
          await deps.piService.setModel(status.sessionId, entry.model);
        } catch (error) {
          deps.multiSessionManager.unsubscribeClient(deps.internalClientId, status.sessionPath);
          await deps.multiSessionManager.disposeLoadedSession(status.sessionPath);
          await archiveSessionPathBeforeDelete(status.sessionPath);
          await unlink(status.sessionPath).catch(() => undefined);
          await deps.sessionRegistry.delete(status.sessionId);
          throw new RuntimeOpError(
            ErrorCode.MODEL_NOT_APPLIED,
            `Requested Pi model '${entry.model}' was not applied: ${error instanceof Error ? error.message : String(error)}. Use the exact 'provider/model' selector from the models list.`,
          );
        }
      }
      const effectiveModel = deps.multiSessionManager.getAgentSession(status.sessionPath)?.model;
      try {
        assertResolvedPiModelAllowed(
          effectiveModel ? `${effectiveModel.provider}/${effectiveModel.id}` : entry.model,
          deps.blockedPiProviders ?? config.internalApiBlockedPiProviders,
        );
      } catch (error) {
        deps.multiSessionManager.unsubscribeClient(deps.internalClientId, status.sessionPath);
        await deps.multiSessionManager.disposeLoadedSession(status.sessionPath);
        await archiveSessionPathBeforeDelete(status.sessionPath);
        await unlink(status.sessionPath).catch(() => undefined);
        await deps.sessionRegistry.delete(status.sessionId);
        if (error instanceof PiProviderNotAllowedError) {
          throw new RuntimeOpError(error.code, error.message);
        }
        throw error;
      }
      if (entry.thinkingLevel) {
        const agentSession = deps.multiSessionManager.getAgentSession(status.sessionPath);
        if (!agentSession) {
          throw new Error('Pi session not loaded');
        }
        agentSession.setThinkingLevel(entry.thinkingLevel);
      }
      // Defect 9: report the model the session actually resolved to — never
      // echo the request. modelSelector carries what was asked for.
      const resolvedForResponse = deps.multiSessionManager.getAgentSession(status.sessionPath)?.model;
      return {
        sessionId: status.sessionId,
        sessionPath: status.sessionPath,
        runtime: 'pi',
        model: resolvedForResponse ? `${resolvedForResponse.provider}/${resolvedForResponse.id}` : entry.model,
        ...(entry.model !== undefined ? { modelSelector: entry.model } : {}),
        cwd,
      };
    }

    default: {
      // createOneSession is only called after batchCreateBodySchema validation,
      // which restricts runtime to the four supported values. Reject explicitly
      // rather than falling back to Pi for an unknown runtime.
      throw new Error(`Unsupported runtime: ${runtime}`);
    }
  }
}
