# Internal API Orchestration Guide

> Task-oriented guide for using Pi Web UI's Internal API as a local multi-agent orchestration surface.
>
> Read [`INTERNAL-API.md`](./INTERNAL-API.md) for the canonical endpoint reference and [`INTERNAL-API-CONTRACT.md`](./INTERNAL-API-CONTRACT.md) for compatibility/versioning rules. Read this guide when you want to spawn child sessions across runtimes, monitor them, collect their results, and hand context between them.
>
> Important framing: the Internal API began as a **live-validation API** for exercising real runtime sessions during development and troubleshooting. Orchestration is now its main day-to-day use: a parent agent in any harness driving children across Pi, Claude Code, OpenCode, Antigravity and Command Code. For the short overview, how it is used and how to adopt it, read [`ORCHESTRATION-OVERVIEW.md`](./ORCHESTRATION-OVERVIEW.md) first. Runtimes still differ in what they can do mid-turn, so check `/capabilities` rather than assuming.
>
> **Safety boundary:** live validation must target a disposable validation server by default, not the running production Web UI. Production validation requires explicit user permission and the CLI-level `--allow-production` acknowledgement.

## What this guide is for

Use this guide when a **parent agent**, Agent OS style local consumer, or local automation process wants to:
- choose different runtimes/models for different subtasks
- create several child sessions in parallel
- monitor progress while those children work
- collect transcripts/results in one common format
- transfer useful context from one child into another session
- sum usage/cost across the children

Typical example:
- a Pi Coding Agent parent agent receives a large coding task
- it decides planning is best on Claude, code generation is best on OpenCode,
  and a comparative check is best on Antigravity
- it creates one child session on each runtime
- it prompts them independently
- it monitors them, gathers their results, and continues the parent task with
  the combined output

## Live-validation guardrails

When the task is validation rather than ordinary orchestration, never use the default production socket (`~/.pi-web-ui/internal-api.sock`) just because it exists. Use this flow:

1. Start `npm run validate:server` with an isolated validation directory.
2. Pass the printed `--socket` and `--token-path` into `validate:live`, `validate:long-horizon`, or your custom client.
3. Tear the validation server down after collecting evidence.
4. Report that production was untouched.

Do not stop, restart, or redeploy `pi-web-ui.service` during validation unless the user explicitly asked you to control the production service. If the user genuinely wants production validation, say so in the report and use `--allow-production`.

## The thin parent client (`pi-orch`)

Parents do not need to hand-write curl against this API. The companion repo
[`valtterimelkko/pi-orch`](https://github.com/valtterimelkko/pi-orch) (no runtime
dependencies beyond Node's standard library) provides a thin client for exactly
that: an importable module (`src/index.ts`) and a shell-friendly CLI
(`bin/pi-orch`) with the verbs `spawn`, `prompt`, `wait`, `result`, `verify`,
`cleanup` and `status`.

- `spawn` wraps create with the route tuple (runtime, live `/models` selector,
  thinking level, cwd), durable retention, an optional goal, and C4 preflight;
  it always sends `X-Parent-Session` from `PI_WEB_UI_SESSION_ID` /
  `PI_SESSION_ID` when present, so lineage is recorded without extra work.
- `prompt` does detached dispatch with an idempotency key and records the runId.
- `wait` never polls. It registers a watch on the child and blocks in the
  server's long poll (`GET /watches/wait`), advancing the cursor, with a
  deadline. It distinguishes `interruptedByRestart`, `NEVER_STARTED`,
  `RUN_BUDGET_EXCEEDED` and `RUN_TRANSPORT_LOST`, and survives a server restart
  by re-registering the watch (`fireIfSettled`).
- `result` returns the receipt's `finalText`, the parsed completion block
  (`completion`, C3b), the typed parse error if any (`completionError`), which
  delimiter matched (`completionDelimiter`), which record it came from
  (`completionSource`: the receipt, or the session's `latestCompletion` for
  the receipt-less goal-turn class) and evidence pointers.
- `verify` re-checks the child's completion claims against the filesystem with
  read-only git: claimed commits exist in their claimed repos (reachability
  checked against `--since <base>` when given), `filesChanged` entries show
  CHANGE evidence (claimed-commit diff or working-tree dirtiness), claimed commands
  and tests are recorded, and a claimed test is re-run ONLY when the parent
  names the exact command (`--rerun "cmd"`, run in the child's cwd with a
  timeout). Nothing is ever mutated. Verdicts: `verified` (exit 0),
  `contradicted` (exit 20), `unverifiable` (exit 21).
- `cleanup` releases the owned retention lease, then deletes the session.
- `status` lists children by parent (`?parent=`, contract 1.54.0) with busy
  state, goal state and last receipt.

It honours `Retry-After` on 429/503 with a bounded retry budget and uses a
documented exit-code table (the `pi-orch` README). Output is JSON with
`--json`, human-readable otherwise.

**Contract drift guard.** This repo generates a committed snapshot of the
routes, request schemas, response types, error codes and contract version the
client consumes: `docs/contract/internal-api-client-snapshot.json`, produced
deterministically by `npx tsx scripts/generate-client-snapshot.mts` from the
server's zod schemas (`session-validation.ts`, `dispatch-preflight.ts`) and
internal-api types (`--check` verifies without writing; `--out <path>` writes
elsewhere). The entry must stay `.mts`: the root `package.json` declares no
`"type"`, so a `.ts` entry loads as CommonJS under tsx and the ESM-only Pi SDK
root export fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`
(`client-snapshot-generator-entry.test.ts` guards it).
`server/tests/unit/internal-api/client-snapshot-drift.test.ts`
regenerates the snapshot and fails CI when a server schema or type changes
without regenerating it. The client's own tests validate its builders and
parsers against that snapshot (read from the main checkout by default,
overridable via `PI_ORCH_SNAPSHOT_PATH`). The snapshot is not wire-visible, so
it carries no contract bump by itself; the client learns of a newer server at
runtime by comparing the snapshot's `contractVersion` with live
`/capabilities` and flags a stale snapshot.

### Child completion blocks (`pi-completion/v1`, C3a server / C3b client)

Since contract 1.58.0 the server captures a structured end-of-task report from
children: a fenced code block with info string `completion` holding one JSON
object for schema `pi-completion/v1` (status, summary, commands with exit
codes, tests, commits with absolute repo paths, filesChanged, openIssues,
blockedReason). The capture is additive: runs whose final assistant text carries
a valid block expose `completion` (+`completionDelimiter`) on the run receipt;
a malformed block surfaces the typed `completionError` instead; and turns that
hold no receipt (goal-engine continuations, extension resumes) are captured on
the session surface as `latestCompletion` on `GET /sessions/:id` — newest
capture wins across aliases. The client side (C3b) closes the loop:

- **Dispatch template.** `pi-orch prompt` and `pi-orch spawn
  --goal-objective` append the instruction paragraph by default (one module
  constant in `pi-orch`, byte-pinned by test to the wording live-proved
  at a 16/16 parse rate in C3a); `--no-completion-template` opts out.
- **Read-back.** `pi-orch result <runId>` returns the parsed block (receipt
  first, session surface for goal children), the parse error, the delimiter
  and the provenance.
- **Verification.** `pi-orch verify <sessionId> [--run-id] [--since <base>]
  [--rerun "cmd"]` re-checks the block's cheap facts against the filesystem
  (read-only git, no network, no writes; only the parent-named `--rerun`
  command is ever executed) and exits 0/20/21 for
  verified/contradicted/unverifiable. A parent should treat `verify`
  `contradicted` as a correction trigger — the class of failure C3 exists to
  cut.

## Orchestration pack and client

The discipline *around* this API — how a parent plans waves, keeps children bounded, waits without polling, demands evidence before accepting, and keeps credentials out of the artefacts — is packaged as portable agent skills in the public **[Pi Web UI orchestration pack](https://github.com/valtterimelkko/agent-workflow-skills/blob/main/packs/pi-web-ui-orchestration-pack/README.md)**:

- **`pi-web-ui-internal-api-orchestration`** — the parent's loop against this API (discover, create, dispatch, watch, read results, verify, clean up), including the mandatory child directive and the dispatch template.
- **`long-horizon-waiting-strategies`** — going idle safely: the pre-idle checklist, wake mechanisms per harness, model-free backstops, and liveness-correct supervision.
- **`agent-os-child`** — the skill every dispatched child is told to follow: owned paths, commit and evidence discipline, hand-back by ending the turn, never self-sign-off.
- **`secret-scanning`** — credential scanning with gitleaks before anything is published.

The companion **`pi-orch`** client (https://github.com/valtterimelkko/pi-orch; the thin client described above) wraps the common loop — `spawn`, `prompt`, `wait`, `result`, `verify`, `cleanup`, `status` — against a drift-guarded contract snapshot, so parents stop hand-writing curl and sleeping in loops.

**Agent OS is not required.** A private coordination layer the author uses; the pack works with Pi Web UI and the client alone.

## What the Internal API can do today

Across the five runtime paths — Pi, Claude, OpenCode, Antigravity, and Command Code (gated by `COMMAND_CODE_ENABLED`) — the current Internal API can now cover the
full Tier-1 orchestration loop:

1. **Discover** — `GET /capabilities`, `GET /models`
2. **Provision** — `POST /sessions`, `POST /sessions/batch`
3. **Prepare** — `POST /sessions/:id/control`
4. **Dispatch** — `POST /sessions/:id/prompt`, `POST /sessions/batch/prompt` (optional `idempotencyKey`, always returns a `runId`)
5. **Monitor** — `GET /sessions/:id/events?mode=snapshot` (bounded read), `GET /sessions/:id/events` (**unbounded SSE — streaming clients only**), `GET /sessions/:id/wait`, `GET /runs/:runId`
6. **Extract** — `GET /sessions/:id/transcript`, `GET /sessions/:id/history`
7. **Transfer** — `POST /sessions/:id/transfer`
8. **Aggregate** — `POST /sessions/usage`
9. **Rediscover** (since 1.30.0) — when you come back later without the id: `GET /sessions?limit=&runtime=&since=&cwd=` lists the full registry newest-first (ended sessions included; per-entry `archived`/`source` fields), and `GET /sessions/native` bounds-scans the direct-CLI stores the registry never sees. See [`INTERNAL-API.md`](./INTERNAL-API.md) (List Sessions / Native discovery).
10. **Teardown** — `POST /sessions/:id/abort`, `DELETE /sessions/:id`

## What is still missing

These are the main limitations to keep in mind when designing orchestrators:

- **No `orchestrationId` or job grouping** — parent/child lineage is recorded
  (`parentSessionId`, `parentSource`, `GET /sessions?parent=...`, including a
  declared native parent such as a Claude Code session id since contract
  1.63.0), but the API has no wider grouping of children into one named
  orchestration. Track that in your own caller state, e.g. with a per-run
  `ownerId` on retention leases.
- **Run receipts are dispatch-scoped, not a queue:** every accepted Internal-API
  prompt has a durable `runId` and receipt, but there is still no general job
  queue or scheduler. Use `GET /sessions/:id/wait` for live status and
  `GET /runs/:runId` for durable dispatch evidence.
- **Pending approvals are not universal** — Claude SDK `AskUserQuestion`
  requests are available through `/approvals/pending`; other runtime/backend
  permission systems may still require live `/events` observation.
- **Claude channel `/events` caveat** — see below.
- **Watch restart semantics** — a watch ledger preserves already-recorded firings, and since the 2026-09-10 watch-defect fix an `active` watch **rehydrates at boot**: broker subscription re-established, pins re-acquired, runtime observer re-attached, live observation continues without re-registration; completion-type watches whose subject settled during the restart get a reconciled firing. Only a watch whose persisted conditions can no longer be resolved reloads as `detached` (re-register to resume). A watch owns a distinct runtime claim, and deleting the watch releases only that claim.
- **Watch onFire wake (contract 1.22.0; steer in 1.32.0)** — a watch can wake a *different* session when a condition fires: `onFire: { type: 'prompt', targetSessionId, message, mode? }` on `POST /sessions/:id/watch`. The canonical pattern is **watch the child, wake the parent**. An idle parent receives a detached, receipted prompt. For a long-running busy Pi or SDK-backed Claude parent, opt into `mode:'steer'` so the wake joins the active turn at the next tool boundary (no new run receipt); other busy runtimes fail honestly. Omitted mode remains `follow_up`. Every attempt records `deliveryKind` or an explicit failure/suppression; transient failures get one bounded retry, and only one steer may be pending per target. Terminal one-shot watches become `done` and release their watch-owned claims while retaining the ledger. Self-targeting is rejected. See `docs/INTERNAL-API.md` (Watch) for the full field reference.

## Recommended orchestration flow

### 1. Discover runtimes and capabilities first

Always start by asking the server what is available now and which contract version it is publishing.

- `GET /api/v1/capabilities` — includes `contract.name`, `contract.majorVersion`, and `contract.contractVersion`
- `GET /api/v1/models`
- `GET /api/v1/capacity` — process-local turn budget, interactive reserve, and measured memory headroom (contract `1.12.0+`)

Useful debugging/introspection, notification, model-control, run-identity, and
health, evidence, receipt-correctness, exact-profile, retention, admission, dispatch-integrity, and run-liveness additions landed in contract `1.3.0` through `1.14.0`:

- `GET /api/v1/diagnostics` — self-service recent logs (secret-scrubbed) when something looks off; `1.9.0` adds `requestId`, `runId`, `runtime`, `component`, and `since` selectors plus a bounded process-local `operational` snapshot.
- `GET /api/v1/sessions/:id/evidence` — `1.10.0` compact one-call troubleshooting bundle; resolves aliases, returns bounded diagnostics and durable receipt summary, and links to deeper reads. Contract `1.14.0` adds separate retention/residency projections and a bounded three-run liveness chronology; `1.19.0` adds compact output dispositions to that chronology while full output counts remain on the receipt/expanded run reads. Use this before separate `/info`, `/diagnostics`, and transcript calls.
- `GET /api/v1/health` — use the additive `runtimeHealth` matrix for per-runtime checks; the legacy `runtimes` strings/top-level status are compatibility projections.
- `GET /api/v1/events/types` — machine-readable catalogue of normalized event kinds on the `/events` stream.
- `GET /api/v1/sessions/:id/transcript?view=screen` — a read-only “what the user sees” projection for a finished or in-progress session, without browser automation.
- `POST /api/v1/notifications`, `GET /api/v1/notifications/:id`, and `GET /api/v1/notifications` — durable explicit acceptance, pollable delivery status, and recent delivery history. Reuse one `Idempotency-Key` across retries (contract `1.8.0+`).
- `POST/DELETE/GET /api/v1/sessions/:id/notifications...` — opt a child session into `agent_end` notifications and verify the opt-in/delivery state.
- `GET /api/v1/runs/:runId` — durable run receipt lookup for accepted, detached, or retried dispatches. Contract `1.10.1` ensures Pi completion waits for `agent_end` across auto-compaction; on older servers, treat Pi `completed` without `agentEndAt` as contradictory/nonterminal evidence. Contract `1.11.0` adds `modelSelector`; `1.14.0` adds payload-free activity/watchdog/terminal/cessation evidence; `1.18.0` adds optional Command Code `tokenUsage` from the matching terminal result only; `1.19.0` adds payload-free normalized-output `outputEvidence` with `text`, `no-text`, or `unknown` dispositions. A terminal receipt releases capacity but does not by itself prove nested-process or workspace quiescence or a substantive answer. Pi Internal API receipts may also carry `phase7Shadow` (Phase 7 Pi shadow classification); treat its `shared-service` resource identity as explicit evidence of the shared Pi control process. Contract `1.45.0`: a never-executed Pi prompt now fails fast as `PROMPT_NOT_EXECUTED` (seconds, normal terminal fan-out) instead of stalling to the watchdog; a session whose lease is held by a live foreign runtime refuses dispatch up front as `409 SESSION_OWNED_BY_OTHER_RUNTIME` (ownerPid/ownerMode on the body, no receipt created), and a dead owner is recovered automatically (dispose→rehydrate, pins preserved) before the dispatch proceeds — adoption responses additionally report a display-only `ownership` snapshot and never recover or modify leases.
- `GET /api/v1/models` — model-specific `thinkingLevels`; use this before requesting `max` for Claude or Pi sessions. Contract `1.17.0` adds the feature-gated server-local Command Code runtime, `1.18.0` adds its run-scoped terminal usage evidence, and `1.19.0` adds bounded normalized-output evidence on receipts. The Internal API Pi-provider execution policy still applies: blocked providers are omitted here and exposed at `/capabilities.features.piProviderPolicy.blockedProviders`.
- `POST /api/v1/sessions/:id/control` with `{action:"set_thinking_level",level:"max"}` — available when the selected model advertises `max` (contract `1.7.0+`).

When Command Code is enabled, choose any id returned by `/models` (the CLI's advertised catalogue minus a committed premium-model exclusion list; contract 1.20.0 removed the `invocationRole`/attestation requirement — both are accepted and ignored). The server enforces configured cwd roots, owns the fixed argv, and resumes only its stored native id; callers cannot choose flags, environment, executable, or native transcript paths. Discovery is one bounded `--version` plus one `--list-models` probe at startup, and subprocess completion waits for pipe `close` so final NDJSON frames cannot be lost after process exit. Browser and Internal API callers share the same one-subprocess runtime; a session is a session. Command Code stays excluded from MCP and default disposable `all` validation. Agent OS quota evidence must come from its authenticated local Internal API adapter plus a bounded proof; health/capacity availability alone remains fail-closed `unknown`.

These are especially helpful during orchestration setup or when a child session behaves unexpectedly, because they let you inspect the server without shell access.

This is a trusted same-host multi-client API, not a multi-tenant boundary: every
client with the shared bearer token can inspect and control every session. Keep
per-orchestration ownership in your caller state rather than assuming server-side
RBAC.

The Internal API refuses Pi agent execution through providers blocked by the
operator policy (default: none — the direct `openai` provider and the
OpenRouter gateway catalogue are both intentionally served since 2026-09-11;
re-block any exact provider id via `INTERNAL_API_BLOCKED_PI_PROVIDERS`) even when the target
session was originally created in the browser. `openai-codex` is a distinct
subscription provider and remains eligible. Do not work around a
`PROVIDER_NOT_ALLOWED` response by guessing an omitted model; choose from the
returned model list. This automation-only policy does not affect browser
sessions, dictation/Drive Mode dictation, or TTS.

This lets you decide:
- which runtimes are installed and healthy
- whether a runtime supports follow-up, replay, approvals, or thinking level
- which models are currently available without restarting the server
- for Claude specifically, whether you want a base alias (`sonnet`) or an explicit profile-backed model (`profile:<id>`) tied to a chosen backend (every Claude profile is the native Anthropic subscription; contract 1.72.0)

When `GET /api/v1/models` returns Claude entries such as `profile:claude-sonnet-sdk-subscription`, treat those as the safest way to request an exact Claude backend route. They may also include `backend` and `claudeModel` metadata so you can deliberately choose SDK vs direct vs channel-backed paths.

### 2. Create child sessions

For one child:
- `POST /api/v1/sessions`

For many children at once:
- `POST /api/v1/sessions/batch`

Track returned `sessionId`, `runId`, and `retention.leaseId` values in your own
orchestrator state, because the API does not store parent-child relationships.
For long work, request atomic create-time `retention` rather than create then pin:

```json
{"runtime":"pi","retention":{"mode":"resident","ttlSeconds":7200,"ownerId":"attempt-123"}}
```

Choose `durable` when recoverability is enough, or `resident` when the loaded
runtime object must survive idle cleanup. API leases never consume the human
Web UI's five-per-runtime human pin slots.

If the child is a Claude session and you care about the exact backend, choose it at creation time:
- `model: "profile:<id>"` — easiest if you discovered the profile through `/models`
- `profileId: "<id>"` — explicit alternative for automation clients

That lets one orchestration run compare, for example:
- Claude Sonnet via the SDK profile
- Claude Sonnet via the CLI-direct profile
- Claude Opus via the SDK profile

(GLM has nothing to do with the Claude runtime since contract 1.72.0; run GLM on the Pi runtime's `zai` provider, e.g. `zai/glm-5.3-flash`.)

### 3. Prepare child sessions if needed

Use `POST /api/v1/sessions/:id/control` to do things like:
- switch model
- set thinking level
- renew or release one retention lease by `retentionLeaseId`
- use legacy pinning only for older compatible callers

Do this before dispatching long work if the runtime supports the setting you
care about. One owner must never use blanket unpin to clear another owner's
retention.

For Claude, prefer selecting the backend profile at **session creation time** rather than relying on later model switching. Model switching is great within a chosen Claude route, but backend/provider comparisons are usually clearer and safer as one session per profile.

### 4. Dispatch prompts

There are two main patterns.

### Continuing a session after a completed turn

Use ordinary `mode:"prompt"` after you have proved the previous turn terminal.
That starts the next conversational turn directly and records the caller's
intent accurately:

```json
{"message":"Continue with the accepted decision.","mode":"prompt","verbosity":"answers","detach":true}
```

Reserve `mode:"follow_up"` for genuine mid-turn delivery. On Pi it queues while
the turn is active; on idle Pi it is promoted and reports
`dispatchMode:"prompt"`. Other runtimes have no mid-turn follow-up queue and
return `409 SESSION_BUSY` while running. Set `requireActiveTurn:true` when idle
promotion would be incorrect.

### Pattern A — final-answer oriented
Use:
- `POST /api/v1/sessions/:id/prompt` with `verbosity=answers` for a short
  synchronous turn; or
- `POST /api/v1/sessions/batch/prompt` for a bounded batch whose caller will
  remain connected until all answer bodies return.

### Pattern B — durable/disconnect-safe orchestration
For work that may outlive the caller, use:

```text
capacity preflight
  → atomic create with required durable/resident retention
  → prompt with verbosity=answers, detach=true, idempotencyKey=<stable-key>
  → retain sessionId + runId
  → poll GET /runs/:runId or GET /sessions/:id/wait (and /info)
  → read /sessions/:id/transcript or ?view=screen
  → transfer/usage/cleanup as needed
```

`detach:true` is valid only with `verbosity=answers` and keeps the turn running
server-side after disconnect. A `tasks` or `full` prompt is a live SSE
supervision stream, not a durable job; disconnecting that stream cancels the run
and aborts the runtime. `GET /sessions/:id/events` is useful supervision and
can replay a bounded recent buffer (`?mode=snapshot`, or the automatic late-
subscriber replay), but `/wait` + receipts + transcript are the
completion evidence for a durable flow.

> **`GET /sessions/:id/events` is an unbounded SSE stream.** Without a `timeout`
> parameter it ends only when the client disconnects, and its 15-second
> heartbeat defeats idle timeouts. Never call it from a CLI, script, or agent
> tool call that waits for the response body — use `?mode=snapshot` for a
> bounded read, `?timeout=<ms>` (clamped to 300000) for a bounded stream, or
> `/wait` + `/transcript` instead.

### Confirming an interactive answer

Do not equate one HTTP 2xx with completed operator intervention. Track the
answer-delivery ladder as distinct evidence:

1. **accepted** — the HTTP response was accepted;
2. **resolved** — response body says `resolved:true` for the matching
   `requestId`/`toolCallId`;
3. **assistant resumed** — normalized events/transcript show post-answer work;
4. **turn terminal** — `agent_end` and the run receipt are terminal;
5. **cessation evidence** — inspect `receipt.liveness.cessation` and repository/runtime evidence before overlapping recovery. `unconfirmed` or `unknown` requires additional runtime/repository evidence before same-workspace recovery; it is not permission to infer quiescence.

Record timeout/rejection separately. Never set an `ownerAnswerDeliveredAt`-style
field before step 2, and do not claim the turn succeeded before step 4.

### 5. Monitor child progress

### Best default for live progress
- `GET /api/v1/sessions/:id/events?mode=snapshot` — bounded request/response read of recent events; always terminates
- `GET /api/v1/sessions/:id/events` — live normalized event streaming similar to what the web UI sees. **Unbounded SSE: ends only on client disconnect, and its heartbeat prevents idle timeouts. For streaming clients only** — never call it from a shell command or tool call that waits for the body. Add `?timeout=<ms>` (max 300000) to make the server close the stream with a terminal `complete {reason:"timeout"}` event.

Use this when you want normalized event streaming similar to what the web UI
sees. It is supervision, not a durable queue; retain the `runId` and use the
receipt/transcript for completion evidence if the stream may be interrupted.

### Safe fallback when live SSE is not the right choice
- `GET /api/v1/sessions/:id/wait?status=idle&timeout=...`

Use this when:
- you want a simpler orchestration loop
- you are supervising many children and do not need every event
- you are using Claude channel-backed children in parallel

### 6. Read results back

### Preferred default
- `GET /api/v1/sessions/:id/transcript?scope=visible_full` for final-artifact certainty
- `GET /api/v1/sessions/:id/transcript?scope=visible_recent` for compact progress reads

This gives you a runtime-agnostic output format and is usually the best way to
consume child results. For a quick "what did the child say?" check, the run
receipt (`GET /runs/:runId`) carries a bounded `finalText` (last assistant
text, 4096-char tail) since contract 1.47.0 — no transcript call needed. Do not use a compact recent projection to conclude that a
finished run had no answer; compare the full projection with receipt
`outputEvidence`, diagnostics, and history when the result is empty or delayed.

### UI-faithful alternative
- `GET /api/v1/sessions/:id/transcript?view=screen`

Use this when you want the fastest read-only answer to: **what does the user see
right now?** It returns the same session in a screen-oriented projection with
collapsed tool cards, grouped tools, summarized thinking, and a rendered markdown
"text screenshot". `scope=screen` is not valid; use `view=screen`. Add
`expand=tools,thinking` only when you need the extra detail.

For a final verdict, require a terminal receipt and stable unchanged receipt,
output-evidence, and transcript observations across the configured bounded
quiescence readback window. `outputEvidence.disposition=no-text` or `unknown`
means the answer is non-conclusive, not that transport loss has been proven.

### Lower-level alternative
- `GET /api/v1/sessions/:id/history`

Use this when you need replay/event-like detail closer to what the UI rebuilds.

### 7. Transfer context between sessions

Use:
- `POST /api/v1/sessions/:id/transfer`

This mirrors the web UI's own transfer flow. You can:
- transfer into an existing target session
- create a fresh target session as part of the transfer
- choose `visible_recent` or `visible_full`

This is the cleanest way to hand a child session's visible context into the
next runtime without inventing your own transcript framing.

### 8. Aggregate usage

Use:
- `POST /api/v1/sessions/usage`

This is useful when a parent agent wants to compare cost/usage across children
or decide whether to continue with a more expensive runtime.

### 9. Tear children down

Use:
- `POST /api/v1/sessions/:id/abort` to stop a running child
- `DELETE /api/v1/sessions/:id` to remove a child from the registry

## Retain-and-forget: long tasks without polling

For a long child that does not need durable condition detection, atomically
request source-owned retention when creating it:

```text
1. POST /sessions {"runtime":"claude","retention":{"mode":"resident","ttlSeconds":7200,"ownerId":"attempt-123"}}
2. POST /sessions/:id/prompt {"message":"...","detach":true}
   ...time passes...
3. GET /sessions/:id/info
   GET /sessions/:id/transcript
4. POST /sessions/:id/control {"action":"release_retention","retentionLeaseId":"<uuid>","ownerId":"attempt-123"}
```

Use `durable` when restart-safe recovery is enough and `resident` when the
runtime object must remain loaded. Leases default to 24h, cap at 7d, renew by
exact lease id, and do not consume the Web UI's five-per-runtime human pin slots. A watch owns
its own claim; replacing or deleting it releases only that watch claim. Retention
is not execution admission, so preflight `/capacity` and handle final prompt
`429` responses. For `suggested` goals, watch `goal_state` where `status=suggested` (non-terminal, `pendingSuggestion` awaiting owner approval) rather than `goal_end` (which fires only for terminal `achieved`/`failed`/`cleared`).

**Orchestrator backstops and late registration (contract 1.47.0).** Register
the completion watch *before* the detached prompt; when that is not possible
(or after a stale-watch recovery), add `"fireIfSettled": true` so a child that
already finished fires immediately (`reconciled: true`). A managed parent that
cannot run its own timer can add `{"type":"deadline","afterSeconds":N}` to the
watch as a server-side backstop — it fires once, survives restart, and wakes
through `onFire` like any firing. A Claude, Antigravity or Command Code parent
finds its own session id in `PI_WEB_UI_SESSION_ID` (use it for
`X-Parent-Session` and as the `onFire` target).

`detach:true` returns `202` immediately and the turn keeps running server-side
even after you disconnect — so you can fire the task and close the connection.
This needs a
**disposable validation server** when validating (`npm run validate:server`),
never the production instance by default.

## Parent supervision and companion lifecycle

For multi-phase work, keep a durable strategy, a current checkpoint, and bounded
child briefs/evidence. Run independent parent work while available; pause a Pi
parent's Goal Engine before actually idling for children, and explicitly resume
only after that waiting work is settled. Do not use an owner-question exit as a
substitute for supervision pause, or auto-resume budget/error/owner pauses.

Goal-start receipts end at the command boundary, not the objective boundary.
Watch goal-specific terminal and paused-state events; a reused child may emit an
old-goal clear when its next goal starts. See the
[goal API](./INTERNAL-API.md#goal-function-contract-1270) and reconcile exact
objective/session identity rather than accepting the first firing.

A bare CLI needs a real local delivery path; a server observer alone cannot wake
it. A local `watch-wake` companion extension or mod for your harness
provides generation-aware local watches and a `wake_deadline` tool. A deadline
is a model-free wait-window backstop while the host event loop is alive, not a
semantic completion judgement or a way to resurrect a dead parent. An old or
suspect host needs its known-good independent recovery path until the repaired
extension is separately activated. Source, server capability and loaded tool
schema are separate evidence.

Use the advertised [watch generation preconditions](./INTERNAL-API.md#watch-long-horizon-validation)
for owned replacement/deletion. Preserve old ledgers and exact leases, release
only owned resources, and treat ambiguous acknowledgements honestly. These
existing primitives plus a checkpoint suffice; no extra orchestration daemon or
semantic job store was added. The [repair execution report](./plans/execution-reports/ORCHESTRATION-REPAIR-2026-09-07.md)
separates component tests, real-runtime composition and deployment status.

## Which endpoint should I use?

| Need | Best endpoint |
|---|---|
| Discover what is available | `/capabilities`, `/models` |
| Create one child | `/sessions` |
| Create many children | `/sessions/batch` |
| Get only final answers | `/sessions/:id/prompt` with `answers`, or `/sessions/batch/prompt` |
| Watch a bounded snapshot of recent activity | `/sessions/:id/events?mode=snapshot` |
| Watch live progress (streaming clients only) | `/sessions/:id/events` — **unbounded SSE stream; never returns for plain HTTP callers** |
| Wait for completion safely | `/sessions/:id/wait` |
| Start troubleshooting from any session id | `/sessions/:id/evidence` |
| Read child output in one common format | `/sessions/:id/transcript?scope=visible_full` |
| Read what the user sees by default | `/sessions/:id/transcript?view=screen` |
| Get replay-like details | `/sessions/:id/history` |
| Hand context into another session | `/sessions/:id/transfer` |
| Sum usage/cost | `/sessions/usage` |

## Important caveat: Claude channel `/events`

The biggest practical caveat for orchestration today is:

- for **Claude channel-backed** sessions, `GET /sessions/:id/events` can be
  less reliable for **parallel multi-child monitoring on the same host** than
  it is for Pi, OpenCode, and Antigravity

What this means in practice:
- a single Claude child can still be monitored over `/events`
- but if your parent agent fans out into multiple Claude children and expects
  each one to provide a perfectly stable live SSE stream at the same time,
  that assumption is risky
- this is a limitation of the current Claude channel-backed runtime shape, not
  of the OpenCode or Pi event paths

### Recommended response

For Claude-heavy fan-out workflows:
- prefer `GET /sessions/:id/wait` to detect completion
- then use `GET /sessions/:id/transcript` to read the result
- treat `/events` as a nice-to-have live monitor, not as the only source of
  truth for completion or result collection

### Good mixed-runtime pattern

A practical orchestration pattern is:
- use Pi, OpenCode, or Antigravity when you want stronger live fan-out
  monitoring over `/events`
- use Claude children when the model is useful, but collect them via
  `/wait` + `/transcript`
- when comparing Claude routes, create separate children bound to explicit
  profile-backed models so your report can say exactly which backend won

## Example orchestration pattern

```text
1. GET /capabilities
2. GET /models
3. POST /sessions/batch                  # create child sessions
4. POST /sessions/:id/control            # optional prepare step
5. POST /sessions/:id/prompt             # dispatch work
6. GET /sessions/:id/events?mode=snapshot  # bounded read of recent activity
                                           # (bare /events is an UNBOUNDED SSE
                                           # stream — streaming clients only;
                                           # add ?timeout=<ms> for a bounded stream)
7. GET /sessions/:id/wait                # safe completion check
8. GET /sessions/:id/transcript          # collect result
9. POST /sessions/:id/transfer           # hand useful context onward
10. POST /sessions/usage                 # aggregate usage
11. DELETE /sessions/:id                 # cleanup
```

## Example design advice for your use case

If your parent agent lives in the Pi Coding Agent runtime and wants to call three child
agents on other runtimes:

- **OpenCode child** — good fit for `/events` live monitoring
- **Antigravity child** — since contract 1.37.0 the runtime streams real
  events (text deltas, tool calls) from a persistent agy process, so `/events`
  live monitoring works well too; `/wait` + `/transcript` remain fine for
  completion-style collection. It is also a valid `onFire` wake **target**
  (server-promptable; live-validated end-to-end 2026-09-08: antigravity child
  `agent_end` → watch fired → wake turn delivered and answered by an
  antigravity parent session)
- **Claude child** — use `/events` only if you truly need live progress; for
  robustness prefer `/wait` + `/transcript`

That gives you broad functional coverage across the runtime paths without
assuming identical runtime behaviour where the backends are actually different.

## Transcript vs screen view vs history

| Need | Use |
|---|---|
| Runtime-agnostic result extraction | `/transcript` |
| UI-faithful readback for operators/agents | `/transcript?view=screen` |
| Tool/thinking detail only when needed | `/transcript?view=screen&expand=tools,thinking` |
| Replay/debug reconstruction | `/history` |

## Related docs

- [`INTERNAL-API.md`](./INTERNAL-API.md)
- [`INTERNAL-API-CONTRACT.md`](./INTERNAL-API-CONTRACT.md)
- [`LIVE-VALIDATION.md`](./LIVE-VALIDATION.md)
- [`CLAUDE-BACKENDS.md`](./CLAUDE-BACKENDS.md)
- [`OPENCODE-DIRECT-INTEGRATION.md`](./OPENCODE-DIRECT-INTEGRATION.md)
- [`ANTIGRAVITY-INTEGRATION.md`](./ANTIGRAVITY-INTEGRATION.md)
- [`TROUBLESHOOTING.md`](./TROUBLESHOOTING.md)
