import { describe, expect, it } from 'vitest';
import {
  INTERNAL_API_CONTRACT_VERSION,
  type CapabilitiesResponse,
  type ModelsResponse,
  type SessionRuntime,
} from '../../../src/internal-api/types.js';

describe('Command Code Internal API boundary', () => {
  it('adds commandcode server-locally without changing shared browser types', () => {
    const runtime: SessionRuntime = 'commandcode';
    const models: ModelsResponse['models'] = { pi: [], claude: [], opencode: [], commandcode: [] };
    const capabilities: CapabilitiesResponse['runtimes'] = {
      pi: {} as any, claude: {} as any, opencode: {} as any, antigravity: {}, commandcode: {} as any,
    };
    expect(runtime).toBe('commandcode');
    expect(models.commandcode).toEqual([]);
    expect(capabilities.commandcode).toBeDefined();
    // The deliberate version pin. Bumping the contract must be an act someone
    // chooses, and this is where that choice is felt — hence exact, not a floor.
    // 1.59.0: L1 (R5 follow-up wave, 2026-10-03) — /capacity quarantinedOldestAgeMs.
    // 1.60.0: wave K (R5, 2026-10-03) — additive goal interruption surface and
    // one continue after a restart interruption (docs/INTERNAL-API-CONTRACT.md).
    // 1.61.0: W0-c (2026-10-13) — PROFILE_CAPACITY_EXHAUSTED, /capacity claudeProfiles, /models maxConcurrent.
    // 1.62.0: W2 (2026-10-13) — goalId, stalled goal_state, no NEVER_STARTED goal_end, quarantined_debt.
    // 1.63.0: step 1i.2 B (2026-10-16) — native parent linkage (parentKind "native", parentSource "declared").
    // 1.64.0: step 1i.3 (2026-10-16) — nativeSessionId on the sessions list/detail, features.nativeSessionIds.
    // 1.65.0: step 1k (2026-10-17) — sessionClass + Internal API archive/unarchive, features.sessionClass/sessionArchive.
    // 1.66.0: Channel C4 (2026-10-19) — tappable notification actions, features.notificationActions.
    // 1.68.0: devin-parity C1 (2026-11-08) — the devin server-owned goal
    // function (antigravity parity) + servedModel on devin receipts.
    // 1.69.1: devin ACP-boundary behaviour fix (lane D5, 2026-11-08) — a patch
    // bump over 1.69.0; no shape change.
    // 1.70.0: agy-post-turn lane C (2026-11-22) — PROVIDER_QUOTA_EXHAUSTED /
    // PROVIDER_TRANSIENT on the Antigravity run receipt plus additive
    // errorClass/resetAt on the failed turn's agent_end.
    // 1.71.0: queued-delivery and alert robustness (2026-11-25) — optional
    // RunLivenessEvidence.delivery, Devin provider-quota classification.
    // 1.72.0: glm-removal (2026-11-28) — GLM/Z.ai Claude profiles retired; Claude
    // entries are provider "anthropic" only. No route, type or code change.
    // 1.73.0: compacting (2026-12-22) — optional SessionInfo.compacting on a
    // Pi session busy only because it is auto-compacting. Additive only.
    expect(INTERNAL_API_CONTRACT_VERSION).toBe('1.73.0');
  });
});
