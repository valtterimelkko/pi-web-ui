import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { INTERNAL_API_CONTRACT_VERSION } from '../../../src/internal-api/types.js';
import type { ClientContractSnapshot } from '../../../../scripts/generate-client-snapshot.mts';
import {
  BASELINE_SHAPE_SHA256,
  BASELINE_TYPES,
  BASELINE_ROUTES,
  WINDOW_OPEN_DATE,
  WINDOW_OPEN_VERSION,
  canonicalShapeSnapshot,
  guardContractVersion,
  guardSnapshotShape,
  majorMinor,
  parseStabilityWindow,
  shapeFingerprint,
  tableNamesVersion,
  type StabilityExceptionRow,
} from './contract-stability-window-guard.js';

/**
 * C6 — contract stability window (orchestration-scaling plan).
 *
 * The contract moved 1.15.0 → 1.47.0 in about eight weeks; after C1–C5 shipped,
 * the window declares a stable surface so parents and skills can catch up:
 * from 1.58.0 on 2026-09-30, bug fixes only (patch bumps `1.58.x` and
 * documentation); any client-observable new feature (route, field, error code,
 * event type, capability feature, default change) — and therefore any minor
 * bump — needs an owner exception recorded in the window's table.
 *
 * This guard mechanises the declaration:
 * - the contract version's major.minor must stay at `1.58` unless an exception
 *   row names the version that moved;
 * - the client snapshot's shape must stay at the 1.58.0 baseline (fingerprint
 *   of the parsed snapshot minus `contractVersion`, keys recursively sorted)
 *   unless an exception row names the current major.minor. The existing
 *   `client-snapshot-drift.test.ts` catches a schema change WITHOUT
 *   regeneration; this test also catches a properly REGENERATED snapshot whose
 *   route/type/body set differs from the window baseline.
 *
 * The simulated-bump tests below pin the semantics cheaply and deterministically:
 * a patch bump passes, a minor bump and an added field fail, and an owner
 * exception row admits both.
 */

const contractDocPath = fileURLToPath(
  new URL('../../../../docs/INTERNAL-API-CONTRACT.md', import.meta.url),
);
const snapshotPath = fileURLToPath(
  new URL('../../../../docs/contract/internal-api-client-snapshot.json', import.meta.url),
);

const EXCEPTION_ROW: StabilityExceptionRow = {
  date: '2026-09-30',
  decision: 'owner approved (test fixture)',
  what: 'simulated exception for the window guard test',
  version: '1.59',
};

/**
 * The live table's single row (J4, 2026-10-02): a RETROACTIVE record of the
 * owner-accepted 1.58.5 working-set change. The changelog had already
 * documented it as a wire-identical bug fix (the snapshot fingerprints
 * identically to 1.58.0 apart from the version), so this row records the
 * semantic change — it grants nothing. The guard keeps the shape check
 * strict: a patch-version row never satisfies the snapshot-shape exception
 * lookup, because shape changes ride minor bumps whose rows name the
 * major.minor (pinned below).
 */
const RETROACTIVE_1_58_5_ROW: StabilityExceptionRow = {
  date: '2026-10-02',
  decision: 'post-H-b review (owner accepted)',
  what: '1.58.5: /capacity memory.currentBytes and admission memory checks report working set (current − inactive_file), not total',
  version: '1.58.5',
};

/**
 * The live table's second row (L1, R5 follow-up wave 2026-10-03): the owner
 * accepted R5's recommendations, the C6 window closed at R5, and the follow-up
 * wave's additive minor bump (1.59.0 — /capacity `quarantinedOldestAgeMs` and
 * the quarantine reconciliation guard) is authorised under it. This is the
 * row that admits the lane's minor bump and its re-based snapshot baseline.
 */
const L1_1_59_0_ROW: StabilityExceptionRow = {
  date: '2026-10-03',
  decision: 'R5 (owner accepted every recommendation; the C6 window closed at R5)',
  what: '1.59.0 (L1): /capacity gains `quarantinedOldestAgeMs` — age of the oldest quarantined admission lease; quarantined entries gained a reconciliation guard (release on confirmed session quiescence). Additive only.',
  version: '1.59.0',
};

/**
 * The live table's third row (wave K, R5 2026-10-03): the owner's R5 decision
 * "wave K GO, slimmed: continue once after a restart interruption, plus parent
 * visibility". Its additive minor bump (1.60.0) re-based the snapshot baseline
 * again (see BASELINE_SHAPE_SHA256).
 */
const K_1_60_0_ROW: StabilityExceptionRow = {
  date: '2026-10-03',
  decision: 'R5 (wave K GO, slimmed: continue once after a restart interruption, plus parent visibility)',
  what: '1.60.0 (wave K): `SessionGoalProjection` gains the optional `interruption` object and top-level `autoContinued`; a non-continued stop projects as `status: "paused"`, `pausedReason: "interrupted"`; a verified auto-continue emits `goal_state` (never `goal_end`). Additive only.',
  version: '1.60.0',
};

/**
 * The live table's fourth row (W0-c, parent-machinery programme plan): Claude
 * profile concurrency is refused before the run, advertised on /capacity and
 * /models. Its additive minor bump (1.61.0) re-based the snapshot baseline.
 */
const W0C_1_61_0_ROW: StabilityExceptionRow = {
  date: '2026-10-13',
  decision: 'PARENT-ORCHESTRATION-MACHINERY-PLAN W0-c (finding F8; owner plan of record)',
  what: '1.61.0 (W0-c): new typed refusal `PROFILE_CAPACITY_EXHAUSTED` (429, before any run receipt); `GET /capacity` gains `claudeProfiles[{profileId,maxConcurrent,active}]`; `/models` Claude profile entries gain `maxConcurrent`; the profile `maxConcurrent` default rises from 2 to 8. Additive only.',
  version: '1.61.0',
};

/**
 * The live table's fifth row (W2, parent-machinery programme plan): stable
 * goalId, stalled goal_state, no NEVER_STARTED goal_end, quarantined_debt
 * refusals. Its additive minor bump (1.62.0) re-based the snapshot baseline.
 */
const W2_1_62_0_ROW: StabilityExceptionRow = {
  date: '2026-10-13',
  decision: 'PARENT-ORCHESTRATION-MACHINERY-PLAN W2 (owner plan of record)',
  what: '1.62.0 (W2): `SessionGoalProjection` gains optional top-level `goalId` (stamped on every `goal_state`/`goal_end` and on `GET`/`POST /goal`), and `stalled` / `stalledForMs` on a stall `goal_state`; a NEVER_STARTED receipt no longer fires `goal_end`; an admission refusal tipped over by quarantined leases carries body `reason: "quarantined_debt"` (+ `admissionReason`, `quarantinedRuns`, `quarantinedOldestAgeMs`) with the same status/code. Additive only.',
  version: '1.62.0',
};

/**
 * The live table's sixth row (step 1i.2 B, command-centre programme PLAN
 * step 1i): the owner-approved additive minor bump letting a native parent be
 * named (parentKind "native" / parentSource "declared"). Its additive minor
 * bump (1.63.0) re-based the snapshot baseline.
 */
const STEP1I2B_1_63_0_ROW: StabilityExceptionRow = {
  date: '2026-10-16',
  decision: 'COMMAND-CENTRE PLAN step 1i.2 B (owner plan of record; SESSION-RELATIONSHIPS §4.1 B)',
  what: '1.63.0 (step 1i.2 B): `POST /sessions`, `POST /sessions/batch` and adopt accept an explicitly native parent (body `parentSessionId` + `parentKind: "native"`, opaque bare id); persisted and surfaced as the new `parentSource: "declared"`; `GET /sessions?parent=<native id>` returns the declared children instead of 404ing; `features.nativeParentLinkage` advertises it. Additive only.',
  version: '1.63.0',
};

/**
 * The live table's seventh row (step 1i.3, command-centre programme PLAN
 * step 1i, census Q1 recommendation): the owner-approved additive minor bump
 * surfacing the runtime-native session id. Its additive minor bump (1.64.0)
 * re-based the snapshot baseline.
 */
const STEP1I3_1_64_0_ROW: StabilityExceptionRow = {
  date: '2026-10-16',
  decision: 'COMMAND-CENTRE PLAN step 1i.3 (owner plan of record; census Q1 recommendation, BUGS.md rows 2/18)',
  what: '1.64.0 (step 1i.3): `GET /sessions` items and `GET /sessions/:id` gain additive `nativeSessionId` — the id the runtime\'s own process/transcript runs under, recorded the moment the runtime reports it (Claude: CLI session id mid-turn; Antigravity: conversation id at init); `features.nativeSessionIds` advertises it; the Claude detail\'s `nativeSessionId` is corrected to the native id (it previously echoed the Pi Web UI registry session id, duplicating `sessionId`). Additive apart from that correction.',
  version: '1.64.0',
};

/**
 * The live table's eighth row (step 1k, command-centre programme PLAN
 * step 1k, design SESSION-LIFECYCLE §6.2): the owner-approved additive minor
 * bump adding the session class and the Internal API archive routes.
 */
const STEP1K_1_65_0_ROW: StabilityExceptionRow = {
  date: '2026-10-17',
  decision: 'COMMAND-CENTRE PLAN step 1k (owner plan of record; design SESSION-LIFECYCLE §6.2)',
  what: '1.65.0 (step 1k): additive `sessionClass` (only "validation" storable, recorded once at creation, echoed on create/batch/adopt-native responses, `GET /sessions`, `GET /sessions/:id`, `GET /sessions/native`; "child" stays reader-derived from `parentSessionId`) plus `POST /sessions/:id/archive` and `/unarchive` over the browser route\'s prefs-lock + LWW store (pinned → 409 `SESSION_PINNED`, live turn → 409 `SESSION_BUSY`, idempotent); `features.sessionClass` + `features.sessionArchive` advertise them. Additive only.',
  version: '1.65.0',
};

/**
 * The live table's ninth row (channel programme lane ch-tg, design CHANNEL.md
 * §7): the owner-approved additive minor bump adding tappable notification
 * actions (buttons + a server-registered handler) to notifications.
 */
/**
 * The live table's tenth row (devin-parity programme lane A1): the owner's
 * plan-approved additive minor bump adding the Devin runtime over ACP, with
 * the same-day owner ruling fixing the model policy (no allow-list).
 */
const DEVIN_A1_1_67_0_ROW: StabilityExceptionRow = {
  date: '2026-11-08',
  decision: 'DEVIN-PARITY-PLAN W1 lane A1 (owner plan of record; owner ruling 01 the same day: every Devin catalogue model is usable, pricing travels as information)',
  what: '1.67.0 (devin-parity A1): new `devin` runtime over ACP (`devin acp`, gated by `DEVIN_ENABLED`, off by default) — `runtimes.devin` in `GET /capabilities` (backend `acp`, follow-up `queue_while_busy`, no steer), `models.devin` in `GET /models` (+ `models/refresh` covers it) with per-model additive `pricing {free, raw, costTier?}` / `isNew` / `isBeta`, `runtime: "devin"` on create/batch/native-sessions/control/receipts (native ids like `brass-akubra`, registry field `devinNativeSessionId`, native listing over `<DEVIN_HOME>/.local/share/devin/cli/sessions.db` read-only), notification opt-ins accept devin, `RuntimeBackendMode` gains `"acp"`. Additive only.',
  version: '1.67.0',
};

/**
 * The live table's eleventh row (devin-parity programme lane C1): the owner's
 * plan-approved additive minor bump giving the devin runtime the antigravity
 * server-owned goal function and `servedModel` on devin run receipts. No new
 * routes, types or error codes — the snapshot's shape fingerprint is unchanged.
 */
const DEVIN_C1_1_68_0_ROW: StabilityExceptionRow = {
  date: '2026-11-08',
  decision: 'DEVIN-PARITY-PLAN W7 lane C1 (owner plan of record)',
  what: '1.68.0 (devin-parity C1): the devin runtime gains the antigravity server-owned goal function — `POST/GET /api/v1/sessions/:id/goal` accepts `runtime: "devin"` (start/pause/resume/clear/status, same body validation and busy-toleration semantics as antigravity; control records under `<DEVIN_SESSION_DIR>/goal-control/`; a turn-driven sweeper verifies completed turns via `verifyCommand` or the `GOAL_STATUS: ACHIEVED` self-report and continues while unmet, with provider-error strikes and budget exhaustion as antigravity); `/goal …` typed at the devin prompt boundary is intercepted as goal control; create-with-goal arms the ledger; `goal_state`/`goal_end` broker events carry the same projection shapes (incl. `goalId`); `runtimes.devin.supportsGoal: true` + `goalControls`; devin run receipts gain `servedModel` (the session\'s applied model; `modelRebound` stays `false`). No new routes, types or error codes — additive values inside existing optional shapes only.',
  version: '1.68.0',
};

/** The live table's twelfth row: devin native items name their session, and lane D3's model families fold into the same undeployed 1.69.0. */
const DEVIN_WL_1_69_0_ROW: StabilityExceptionRow = {
  date: '2026-11-08',
  decision: 'DEVIN-PARITY-PLAN (owner plan of record; peer report from the preference keeper, 2026-11-08)',
  what: "1.69.0 (devin-parity worklog fix + lane D3 model families): `GET /api/v1/sessions/native` devin items gain optional `sessionName` — the session's name in the shared Devin store (`nativePath` is the store path, common to every devin session, so a bare path could not be read back as one session). Lane D3 (folded into the still-undeployed 1.69.0): devin create honours `thinkingLevel` — a variant id resolves to its sibling id, a family base id (`swe-2-flash`) resolves to `<base>-<level>` with the requested level, else `medium`, else the family's lowest; an unavailable level is `400 INVALID_REQUEST` naming the levels (never substituted); an axis-less model creates unchanged with an honest `thinkingLevelNote`; the batch create path follows the same rule (`BatchCreateResultItem.thinkingLevelNote`); `GET /api/v1/models` devin entries gain additive `family` + `familyName` (the grouping the browser uses to show one choice per family). Watch `onFire` wakes into a BUSY devin target now queue as a deferred follow-up (`deliveryKind: \"deferred-follow-up\"`) instead of failing `SESSION_BUSY` (devin-parity lane C3 live finding). Additive optional fields only; no new routes or error codes.",
  version: '1.69.0',
};

/** The live table's thirteenth row: lane D5's ACP-boundary behaviour fix. A
 *  PATCH bump inside the window needs no owner exception (bug fixes only);
 *  like the retroactive 1.58.5 row this records the semantic change — it
 *  grants nothing: the snapshot fingerprints identically to 1.69.0 apart
 *  from the version string. */
/** The live table's fourteenth row: the owner's 15 Nov 2026 snapshot correction (retention schema exported; no wire change). */
const SNAPSHOT_RETENTION_1_69_1_ROW: StabilityExceptionRow = {
  date: '2026-11-15',
  decision: 'owner, 15 Nov 2026 ("Yes, do the fix now.", Claude Code RC session claude:2198afb5; F-SNAP follow-up of the permanent-roles programme)',
  what: "1.69.1 snapshot correction (no wire change): the client snapshot's `zodSchemas.retention` described the retention body as `{type: \"unknown\", opaque: true}` since the generator was created, because `retentionSchema` in `server/src/internal-api/session-validation.ts` was never exported and the vitest loader silently yielded undefined. The schema is now exported and the snapshot regenerated with its real shape (`mode`, `ttlSeconds`, `ownerId`, `label`; strict). Routes, types, error codes and behaviour unchanged; the shape fingerprint is re-based. pi-orch does not read `zodSchemas.retention`.",
  version: '1.69.1',
};

const DEVIN_D5_1_69_1_ROW: StabilityExceptionRow = {
  date: '2026-11-08',
  decision: 'DEVIN-PARITY-PLAN lane D5 (owner plan of record; parent-verified live bug the same day)',
  what: "1.69.1 (devin-parity D5, behaviour fix): every non-default Devin level failed its first turn live (`session/set_config_option model failed: Invalid params` — Devin's ACP `model` option takes ONE value per family and refuses variant ids with -32602). The public vocabulary is unchanged (variant ids, family ids, `thinkingLevel`, `/models` entries, `family`/`familyName`); the translation happens at the ACP boundary: the session's family `model` value plus a `thought_level` set for a level token the session offers; an unavailable level fails with a clear error naming the levels (never substituted); axis-less ids set no `thought_level`; `set_thinking_level` control now sets `thought_level` directly (no model swap) and the registry/`servedModel` keep naming the variant id. No shape change — the snapshot fingerprints identically to 1.69.0 apart from the version string.",
  version: '1.69.1',
};

/** The live table's fifteenth row (ANTIGRAVITY-POST-TURN-WORK-PLAN P1b lane C):
 *  the owner's plan-approved additive minor bump naming the provider error
 *  classes on Antigravity receipts and the failed turn's `agent_end`. */
const AGY_POST_TURN_C_1_70_0_ROW: StabilityExceptionRow = {
  date: '2026-11-22',
  decision: 'ANTIGRAVITY-POST-TURN-WORK-PLAN P1b lane C (owner plan of record, 22 Nov 2026: execute the plan end to end)',
  what: '1.70.0 (agy-post-turn lane C, provider error classes): two additive error codes name an Antigravity turn that failed because the provider refused it — `PROVIDER_QUOTA_EXHAUSTED` (429; the provider reported `RESOURCE_EXHAUSTED`, so retrying cannot help until the quota resets) and `PROVIDER_TRANSIENT` (503; the provider answered 500/502/503/504, so the same request can succeed after a backoff). A classified Antigravity failure now reaches the **run receipt** as `errorCode: "PROVIDER_QUOTA_EXHAUSTED"` / `"PROVIDER_TRANSIENT"` instead of the generic `RUNTIME_ERROR`; every other runtime and every unclassified failure keeps `RUNTIME_ERROR`. The failed turn\'s broker `agent_end` carries additive `errorClass` (`"quota"` / `"transient"` / `"other"`) and, only when the provider text states one, `resetAt` (ISO 8601). No new routes, fields on REST payloads or defaults; additive error-code values and additive broker-event keys only.',
  version: '1.70.0',
};

/** The live table's sixteenth row (INTERNAL-API-QUEUED-DELIVERY-AND-ALERT-ROBUSTNESS-PLAN):
 *  the owner's plan-approved additive minor bump for receipt delivery evidence
 *  and Devin provider-quota classification. */
const QUEUED_DELIVERY_1_71_0_ROW: StabilityExceptionRow = {
  date: "2026-11-25",
  decision: "INTERNAL-API-QUEUED-DELIVERY-AND-ALERT-ROBUSTNESS-PLAN (owner plan of record: execute the plan end to end, 25 Nov 2026)",
  what: "1.71.0: optional `RunLivenessEvidence.delivery` describes receipt-owned queue/dispatch/removal facts or unconfirmed/late-terminal evidence; queued execution clocks begin at actual dispatch, targeted cancellation cannot abort unrelated work, and no-activity outcomes no longer assert unproven non-execution. Existing provider-quota vocabulary and broker `errorClass`/`resetAt` also cover Devin's evidenced free-model refusal; its goal pauses without autonomous quota retries. No new route, error code or default; optional receipt evidence and additive event semantics.",
  version: "1.71.0",
};

/** The live table's seventeenth row (recovery phase 2, lane W-glmrm): the
 *  owner's 28 Nov 2026 decision to retire GLM/Z.ai from the Claude runtime —
 *  one possible value on Claude entries disappears; no route, type or code. */
const GLM_REMOVAL_1_72_0_ROW: StabilityExceptionRow = {
  date: "2026-11-28",
  decision: "owner, 28 Nov 2026 ~11:05 (\"the GLM profile was a legacy thing … GLM should have nothing to do with Claude Code … remove the entire thing of GLM option within Claude Code runtime or Claude SDK runtime within the internal API, as well as removing the whole GLM profile thing\"; recovery phase 2 lane W-glmrm)",
  what: "1.72.0 (glm-removal): GLM/Z.ai Claude profiles are retired. A Claude profile can no longer carry a provider base URL, a bearer-token source, Claude-to-GLM model aliases or an env block, `anthropic-compatible-token` is no longer a valid auth mode, and `GET /models` plus `GET /capabilities` (`claudeProfiles[]`) list Claude entries only under `provider: \"anthropic\"`. No route, type, field or error code is added or removed; one previously possible value on Claude entries disappears, and the retired `profile:glm53-*` ids resolve to nothing.",
  version: "1.72.0",
};

/** The live table's eighteenth row: the owner's 22 Dec 2026 decision to
 *  expose `compacting` on a Pi session detail (goal-engine compaction-abort
 *  follow-up). Additive only. */
const COMPACTING_1_73_0_ROW: StabilityExceptionRow = {
  date: "2026-12-22",
  decision: "owner, 22 Dec 2026 (\"Do the fixes. And yes, restart after fixes.\"; Claude Code RC session claude:9e7b79fe, goal-engine compaction-abort follow-up)",
  what: "1.73.0 (compacting): `GET /sessions/:id` gains optional `compacting: true` on a Pi session that is `busy` only because it is auto-compacting (no live turn; its `agent_end` already fired). Absent otherwise. Additive only.",
  version: "1.73.0",
};

const CH_TG_1_66_0_ROW: StabilityExceptionRow = {
  date: '2026-10-19',
  decision: 'CHANNEL plan (owner plan of record; design `CHANNEL.md` §7, lane ch-tg)',
  what: '1.66.0 (ch-tg): `POST /api/v1/notifications` accepts optional `actions` (1–3 of `{id, label}`), `actionHandler` (a server-registered name) and `actionRef` — all three or none; delivered notifications carry them; the owner\'s Telegram tap runs the registered handler once and `GET /api/v1/notifications/:id` gains additive `actionTaken` `{action, at, result}`; `features.notificationActions` advertises the limits + registered handler names. Additive only.',
  version: '1.66.0',
};

describe('contract stability window (C6)', () => {
  const doc = readFileSync(contractDocPath, 'utf8');
  const committed = JSON.parse(readFileSync(snapshotPath, 'utf8')) as ClientContractSnapshot;
  const parsed = parseStabilityWindow(doc);

  /** Deep-clone the committed snapshot and hand it a simulated minor bump. */
  function bumpedSnapshot(mutate: (clone: ClientContractSnapshot) => void): ClientContractSnapshot {
    const clone = JSON.parse(JSON.stringify(committed)) as ClientContractSnapshot;
    clone.contractVersion = '1.59.0';
    mutate(clone);
    return clone;
  }

  describe('documented window', () => {
    it('is declared in the contract document', () => {
      expect(parsed, 'docs/INTERNAL-API-CONTRACT.md has no "### Stability window" section').not.toBeNull();
    });

    it('opens at the window baseline version and date recorded by the guard', () => {
      expect(parsed?.openVersion).toBe(WINDOW_OPEN_VERSION);
      expect(parsed?.openDate).toBe(WINDOW_OPEN_DATE);
    });

    it('states the owner-set length (R3: until programme close) with no calendar end date', () => {
      expect(doc).toMatch(/Length \(owner, R3 2026-09-30\): open until the/);
      expect(parsed?.openEnded).toBe(true);
    });

    it('parses the live exception table: the retroactive 1.58.5 row, the L1 1.59.0 row, the wave K 1.60.0 row, the W0-c 1.61.0 row, the W2 1.62.0 row, the step 1i.2 B 1.63.0 row, the step 1i.3 1.64.0 row, the step 1k 1.65.0 row, the ch-tg 1.66.0 row, the devin-parity A1 1.67.0 row the devin-parity C1 1.68.0 row, the devin worklog 1.69.0 row, the devin D5 1.69.1 row, the 1.69.1 snapshot-correction row, the agy-post-turn lane C 1.70.0 row, the queued-delivery 1.71.0 row, the glm-removal 1.72.0 row and the compacting 1.73.0 row', () => {
      expect(parsed?.exceptions).toEqual([RETROACTIVE_1_58_5_ROW, L1_1_59_0_ROW, K_1_60_0_ROW, W0C_1_61_0_ROW, W2_1_62_0_ROW, STEP1I2B_1_63_0_ROW, STEP1I3_1_64_0_ROW, STEP1K_1_65_0_ROW, CH_TG_1_66_0_ROW, DEVIN_A1_1_67_0_ROW, DEVIN_C1_1_68_0_ROW, DEVIN_WL_1_69_0_ROW, DEVIN_D5_1_69_1_ROW, SNAPSHOT_RETENTION_1_69_1_ROW, AGY_POST_TURN_C_1_70_0_ROW, QUEUED_DELIVERY_1_71_0_ROW, GLM_REMOVAL_1_72_0_ROW, COMPACTING_1_73_0_ROW]);
      const withRows = parseStabilityWindow(
        [
          '### Stability window',
          'It opened at contract **1.58.0** on **2026-09-30**; open-ended.',
          '| Date | Owner decision | What | Version |',
          '| --- | --- | --- | --- |',
          '| 2026-10-01 | owner approved | a new route | 1.59 |',
          '',
          '### Changelog',
        ].join('\n'),
      );
      expect(withRows?.exceptions).toEqual([
        { date: '2026-10-01', decision: 'owner approved', what: 'a new route', version: '1.59' },
      ]);
    });
  });

  describe('version guard', () => {
    it('accepts the live contract version now that the 1.73.0 exception row names it', () => {
      expect(parsed).not.toBeNull();
      const verdict = guardContractVersion(INTERNAL_API_CONTRACT_VERSION, parsed!.exceptions);
      expect(verdict.problems).toEqual([]);
      expect(verdict.ok).toBe(true);
      expect(majorMinor(INTERNAL_API_CONTRACT_VERSION)).toBe('1.73');
    });

    it('refuses the live contract version when the exception row is absent (the window rule still bites)', () => {
      expect(guardContractVersion(INTERNAL_API_CONTRACT_VERSION, []).ok).toBe(false);
    });

    it('passes a simulated patch bump (1.58.x) with no exception row', () => {
      const verdict = guardContractVersion('1.58.1', []);
      expect(verdict.ok).toBe(true);
      expect(verdict.problems).toEqual([]);
    });

    it('fails a simulated minor bump (1.59.0) with no exception row', () => {
      const verdict = guardContractVersion('1.59.0', []);
      expect(verdict.ok).toBe(false);
      expect(verdict.problems.join(' ')).toMatch(/1\.59/);
    });

    it('fails a simulated major bump with no exception row', () => {
      expect(guardContractVersion('2.0.0', []).ok).toBe(false);
    });

    it('passes a simulated minor bump when an exception row names the version', () => {
      const verdict = guardContractVersion('1.59.0', [EXCEPTION_ROW]);
      expect(verdict.ok).toBe(true);
      expect(verdict.problems).toEqual([]);
    });

    it('distinguishes 1.59 from 1.5 and 1.58 (prefix safety)', () => {
      expect(tableNamesVersion([{ date: 'd', decision: 'x', what: 'y', version: '1.5' }], '1.59')).toBe(false);
      expect(tableNamesVersion([{ date: 'd', decision: 'x', what: 'y', version: '1.58' }], '1.59')).toBe(false);
      expect(tableNamesVersion([{ date: 'd', decision: 'x', what: 'y', version: '1.59.1' }], '1.59')).toBe(true);
    });
  });

  describe('snapshot fingerprint guard', () => {
    it('committed snapshot shape matches the 1.58.0 window baseline', () => {
      expect(parsed).not.toBeNull();
      expect(shapeFingerprint(committed)).toBe(BASELINE_SHAPE_SHA256);
      const verdict = guardSnapshotShape(committed, parsed!.exceptions, INTERNAL_API_CONTRACT_VERSION);
      expect(verdict.ok).toBe(true);
      expect(verdict.problems).toEqual([]);
    });

    it('route and type sets still match the baseline (explicit enumeration)', () => {
      expect(Object.keys(committed.routes).sort()).toEqual([...BASELINE_ROUTES].sort());
      expect(Object.keys(committed.types).sort()).toEqual([...BASELINE_TYPES].sort());
    });

    it('canonical shape strips only contractVersion (deterministic)', () => {
      const again = JSON.parse(JSON.stringify(committed)) as ClientContractSnapshot;
      expect(canonicalShapeSnapshot(committed)).toBe(canonicalShapeSnapshot(again));
      again.contractVersion = '1.58.1';
      expect(shapeFingerprint(again)).toBe(BASELINE_SHAPE_SHA256);
    });

    it('passes a simulated patch bump: only contractVersion moved', () => {
      const bumped = bumpedSnapshot(() => undefined);
      expect(shapeFingerprint(bumped)).toBe(BASELINE_SHAPE_SHA256);
      const verdict = guardSnapshotShape(bumped, [], '1.58.1');
      expect(verdict.ok).toBe(true);
      expect(verdict.problems).toEqual([]);
    });

    it('fails a simulated added field with no exception row', () => {
      const added = bumpedSnapshot((clone) => {
        (clone.types.SessionInfo.fields as Record<string, unknown>).newWireField = { type: 'string' };
      });
      const verdict = guardSnapshotShape(added, [], '1.59.0');
      expect(verdict.ok).toBe(false);
      expect(verdict.problems.join(' ')).toMatch(/field, error code, zod schema or source-file change/);
      expect(verdict.problems.join(' ')).toMatch(/no exception row/);
    });

    it('fails a simulated added route with no exception row', () => {
      const added = bumpedSnapshot((clone) => {
        (clone.routes as Record<string, unknown>).newThing = {
          method: 'GET',
          path: '/api/v1/new-thing',
          handler: 'handleNewThing',
          sourceFile: 'server/src/internal-api/routes/sessions.ts',
          response: 'SessionInfo',
        };
      });
      const verdict = guardSnapshotShape(added, [], '1.59.0');
      expect(verdict.ok).toBe(false);
      expect(verdict.problems.join(' ')).toMatch(/routes added since the 1\.58\.0 baseline: newThing/);
    });

    it('fails a simulated removed type with no exception row', () => {
      const removed = bumpedSnapshot((clone) => {
        delete (clone.types as Record<string, unknown>).WatchWakeAttempt;
      });
      const verdict = guardSnapshotShape(removed, [], '1.59.0');
      expect(verdict.ok).toBe(false);
      expect(verdict.problems.join(' ')).toMatch(/types removed since the 1\.58\.0 baseline: WatchWakeAttempt/);
    });

    it('passes a simulated route addition when an exception row names the version', () => {
      const added = bumpedSnapshot((clone) => {
        (clone.routes as Record<string, unknown>).newThing = {
          method: 'GET',
          path: '/api/v1/new-thing',
          handler: 'handleNewThing',
          sourceFile: 'server/src/internal-api/routes/sessions.ts',
          response: 'SessionInfo',
        };
      });
      const verdict = guardSnapshotShape(added, [EXCEPTION_ROW], '1.59.0');
      expect(verdict.ok).toBe(true);
      expect(verdict.problems).toEqual([]);
    });

    it('the retroactive 1.58.5 row does not loosen the snapshot shape guard', () => {
      // The guard checks major.minor, and a patch-version row (1.58.5) is a
      // bug-fix record, never a shape admission: inside the window shape
      // changes ride minor bumps whose rows name the major.minor. Both the
      // live table and a synthetic twin of its row must refuse a simulated
      // 1.58.5 shape change — otherwise the row would silently admit any
      // unauthorised shape drift for the rest of the window.
      const added = bumpedSnapshot((clone) => {
        (clone.types.SessionInfo.fields as Record<string, unknown>).newWireField = { type: 'string' };
      });
      const withLiveRows = guardSnapshotShape(added, parsed!.exceptions, INTERNAL_API_CONTRACT_VERSION);
      expect(withLiveRows.ok).toBe(false);
      expect(withLiveRows.problems.join(' ')).toMatch(/no exception row/);
      const withSyntheticTwin = guardSnapshotShape(added, [RETROACTIVE_1_58_5_ROW], '1.58.5');
      expect(withSyntheticTwin.ok).toBe(false);
    });
  });
});
