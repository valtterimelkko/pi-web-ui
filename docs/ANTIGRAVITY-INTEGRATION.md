# Antigravity Integration

> Read this when working on the Antigravity / `agy` runtime path. For first-stop debugging, start with [`TROUBLESHOOTING.md`](./TROUBLESHOOTING.md) and `npm run debug:where -- <session-id-or-runtime-session-id-or-path>`.

Pi Web UI integrates Google's Antigravity agent (Gemini Flash tiers, Claude
models, GPT-OSS) as a fourth runtime path, alongside Pi Coding Agent, the
Claude runtime family, and OpenCode.

## Adopter quick take

Read this doc if Gemini/Antigravity access is one of the reasons you want Pi Web UI.

Recommended public framing:
- **Who this path is for:** users who specifically want Antigravity/Gemini available in the same browser shell as the other runtimes
- **Setup difficulty:** medium
- **Current shape:** persistent `agy` process in structured stream-json mode per session — real token streaming, tool-call visibility, real token usage, native follow-up queueing
- **Main caveats:** no mid-run steering join (queue-only), no approval UI path, and the runtime runs with a higher-trust permission posture than Pi or richer Claude/OpenCode paths

## Architecture

```
Browser → WebSocket /ws → WebSocketConnectionManager → AntigravityService
                                                            │
                          AgyStreamProcess (1 per live session, respawn on demand)
                                                            │  stdin:  {"event":"user",…} NDJSON
                                                            ▼
                                              agy --input-format stream-json
                                                  --output-format stream-json
                                                  [--model <slug>] [--conversation <uuid>]
                                                            │  stdout: init / step_update / result NDJSON
                                                            ▼
                                                     AgyEventNormalizer
                                                            ▼
                                            NormalizedEvent pipeline (WS + /events)
```

The runtime uses a **persistent process per session** in agy's structured
headless mode (agy ≥ 1.1.27): one warmed conversation, one `result` event per
turn, streamed `text_delta` fragments (~200 ms cadence), per-step tool events,
and real token usage. Setting `ANTIGRAVITY_STREAM_MODE=false` restores the
legacy text print-mode wrapper (rollback hatch).

Validated protocol facts behind this design (live-validated 2026-09-08 against
agy 1.1.27; full capture in the pi-enhancement research doc
`2026-09-08-agy-json-headless-live-validation.md`):

- **Streaming invariant:** the concatenation of all `text_delta` fragments in
  a turn equals `result.response` byte-for-byte.
- **Queue semantics:** a user event written while a turn runs is buffered by
  agy and executed as the next turn (native follow-up queueing). There is no
  mid-run join: signals kill the whole session process.
- **Resume:** `--conversation <id>` (into one-shot or persistent processes)
  carries full context without replaying old events; `result.response` is only
  the new turn's reply.
- **Loud failures:** unknown `--model` values, effort conflicts, and unsupported
  effort axes fail fast with a structured ERROR envelope (exit 1, zero usage,
  no model call) — the historic silent-downgrade behaviour no longer exists.
- **Conversation-id hazards:** an invalid conversation id silently creates a
  new conversation (detected via `result.conversation_id` mismatch, surfaced as
  a warning, actual id persisted); an *empty* id resumes an unrelated recent
  conversation and is never sent.

## Key Files

| File | Purpose |
|---|---|
| `server/src/antigravity/antigravity-service.ts` | Main service — session management, stream turn execution, follow-up queue, model/thinking-level changes, model listing |
| `server/src/antigravity/agy-stream-process.ts` | Child lifecycle: spawn args, NDJSON framing, FIFO turn queue, stall/timeout watchdogs, abort, idle shutdown |
| `server/src/antigravity/agy-event-normalizer.ts` | Pure stream→NormalizedEvent translator with per-turn accumulator (text, tools, usage) |
| `server/src/antigravity/agy-event-types.ts` | Lenient Zod schemas for the agy wire surface + `helpTextSupportsStream` capability probe |
| `server/src/antigravity/agy-models.ts` | `agy models` parsing, slug canonicalisation, sibling-derived thinking levels, effort validation |
| `server/src/antigravity/antigravity-session-store.ts` | JSONL turn store at `~/.pi-web-ui/antigravity-sessions/<id>.jsonl` (turns carry usage/tools in stream mode) |
| `server/src/antigravity/antigravity-history-replay.ts` | Converts stored turns into normalized replay events (incl. stored tool calls) |
| `server/src/antigravity/antigravity-session-subscribers.ts` | Tracks which WebSocket clients subscribe to which sessions |

## Subprocess Invocation

```bash
agy \
  --input-format stream-json \
  --output-format stream-json \
  --model gemini-3.8-flash-medium \      # canonical slug (init.model echoes it)
  --conversation <uuid>                  # omitted on first turn; never empty
```

The binary path defaults to `/root/.local/bin/agy`, overridable via `AGY_BINARY`.
Prompts are written to stdin as `{"event":"user","message":{"content":…}}`, one
line per turn. The process is spawned lazily on the first prompt, kept warm
across turns (spawn cost ~2.5 s is paid once), and shut down after the idle
timeout (`antigravityIdleTimeoutMs`) by closing stdin (agy exits 0 cleanly).

## Conversation Continuity

The conversation UUID lives in `RegistryEntry.antigravityConversationId` and in
each stored turn. It now comes from the stream itself (`init`/`result` events)
— no filesystem diffing, no log scraping. A mismatch between the stored id and
the id the result reports is surfaced as a warning and the *actual* id is
persisted (an invalid stored id makes agy start a fresh conversation).

Crash recovery: a killed process finalises its in-flight turn as an error, and
the next prompt respawns with `--conversation <last-known-id>` and retries.

## Model + Thinking-Level Selection

- `agy models` prints `<slug>\t<Label>`; both forms are accepted by `--model`,
  but the **slug is canonical** (init.model echoes it; `/models` selectors
  expose the slug).
- **Thinking level = sibling slug swap** (`gemini-3.6-flash-low` →
  `…-high`), derived per model from actual catalogue siblings. Models without
  a level axis (gpt-oss-120b) expose `thinkingLevels: []` and reject level
  changes loudly (Claude Opus/Sonnet 5.5 moved to real low/medium/high sibling
  selectors, and Gemini 4 Neon/Hydrogen add a real `xhigh` sibling).
  `--effort` is never passed (live-validated: it conflicts with
  baked-level slugs and is unsupported for non-Gemini families).
- Model/thinking changes while a turn runs return 409 `SESSION_BUSY`; when
  idle, the warm process is dropped and the next turn respawns with the new
  `--model`, resuming the same conversation.

## Event Format

Per turn (normalized, same pipeline as other runtimes):

```
agent_start                                   (service, on prompt accept)
  message_start/user … message_end            (service)
  message_start(assistant)                    (normalizer, first text delta)
  message_update (text_delta …)               (streamed, ~200 ms cadence)
  tool_execution_start / tool_execution_end   (per tool step; tool_info)
  stream_activity                             (non-content steps: liveness)
  message_end(assistant)                      (service, after durable persist)
agent_end {usage:{input,output,thinking,cacheRead,total}, agyStatus, numTurns}
```

Failed turns emit a visible assistant error body + `agent_end` (no blank
screen). `agyStatus` carries the raw agy terminal status
(SUCCESS/ERROR/WAITING/…).

### Tool surfacing parity (contract 1.39.0)

- The shared `VISIBLE_TOOL_NAMES` allowlist includes the full live-captured
  agy 1.1.27 inventory (`AGY_VISIBLE_TOOL_NAMES`, 57 names), so tool cards
  render in BOTH the browser message list and the Internal API
  `transcript?view=screen` / evidence screen expansion.
- The agy wire sends tool parameters only on the DONE step; the server
  re-surfaces them as additive `args` on `tool_execution_end`, and the client
  patches the card, so live cards match replay. `write_to_file` ends with
  empty output on the wire — the server synthesizes `Wrote <TargetFile>`.
- Card presentation maps onto the pi families (`run_command`→Shell,
  `write_to_file`→Write, `view_file`→Read, replace-family→Edit,
  `command_status`→**Background process**, `invoke_subagent`→Subagent).
  agy's background-command lifecycle (`run_command` + `command_status` +
  `send_command_input`) is therefore visible as it happens.
- No streaming partial tool output exists on the agy wire (verified: an 8 s
  `run_command` emits nothing between ACTIVE and DONE) — a running card shows
  name/args/spinner until completion.
- The final assistant message is emitted exactly once: the streamed message is
  closed by the service after durable persist, never re-emitted.

### Context usage semantics

`getContextUsage` reports the **real request size**: `input + cacheRead` of
the last finalised turn, against the model's static window
(`ANTIGRAVITY_MODEL_CONTEXT_WINDOWS`). agy's `usage.total` is `input + output`
ONLY and understates the context ~2.6× (live-measured 2026-09-09: turn 1 real
148,489 = 14.2% vs 44,704 = 4.3% displayed previously). Session stats carry
cumulative token sums over finalised turns; the session-info modal shows both
plus the durable transcript path and the native conversation id.

### Session identity

The displayed session id is the pi-web-ui registry UUID (stable across
transfer/watch — the same convention as every runtime). The native agy
conversation UUID is stored per turn and surfaced as `nativeSessionId`
(session-info modal, "Native Session ID").

### Working-directory caveat (upstream agy)

The agy child is spawned with the session cwd (echoed in `init.cwd`), but the
model-facing workspace root agy advertises is `/root` regardless (`--add-dir`
does not change it). Prompts should use absolute paths; files may otherwise
land under `/root` even when the session cwd differs.

## Session Registry

Sessions are stored in `~/.pi-web-ui/session-registry.json` with:
- `sdkType: 'antigravity'`
- `antigravityConversationId?: string`

## Configuration

All config lives in `server/src/config.ts`:

| Variable | Default | Env override |
|---|---|---|
| `antigravityEnabled` | `true` | `ANTIGRAVITY_ENABLED` |
| `antigravityStreamMode` | `true` | `ANTIGRAVITY_STREAM_MODE` (`false` = legacy text mode) |
| `antigravitySessionDir` | `~/.pi-web-ui/antigravity-sessions` | `ANTIGRAVITY_SESSION_DIR` |
| `antigravityDefaultModel` | `'Gemini 4 Hydrogen (Medium)'` | `ANTIGRAVITY_DEFAULT_MODEL` |
| `antigravityPromptTimeoutMs` | `3600000` (60m; runaway backstop) | `ANTIGRAVITY_PROMPT_TIMEOUT_MS` |
| `antigravityIdleTimeoutMs` | `1800000` (30m) | `ANTIGRAVITY_IDLE_TIMEOUT_MS` |
| `antigravityMaxSessions` | `4` | `ANTIGRAVITY_MAX_SESSIONS` |
| `antigravityMaxPinnedSessions` | `5` | `ANTIGRAVITY_MAX_PINNED_SESSIONS` |
| `antigravityCleanupIntervalMs` | `60000` (1m) | `ANTIGRAVITY_CLEANUP_INTERVAL_MS` |
| `antigravityHeartbeatIntervalMs` | `5000` (5s; legacy mode only) | `ANTIGRAVITY_HEARTBEAT_INTERVAL_MS` |
| `antigravityStallTimeoutMs` | `300000` (5m; stream mode = no-events gap) | `ANTIGRAVITY_STALL_TIMEOUT_MS` |
| `antigravityToolStallTimeoutMs` | `1800000` (30m; no-events gap while a tool step is in flight) | `ANTIGRAVITY_TOOL_STALL_TIMEOUT_MS` |
| `antigravityMaxAttempts` | `2` | `ANTIGRAVITY_MAX_ATTEMPTS` |

## Capabilities

Reported via Internal API `/api/v1/capabilities` (stream mode):

```json
{
  "antigravity": {
    "available": true,
    "enabled": true,
    "backendMode": "stream-json",
    "supportsFollowUp": true,
    "followUpSemantics": "queue_while_busy",
    "supportsSteer": false,
    "supportsModelSwitch": true,
    "supportsThinkingLevel": true,
    "supportsPinning": true,
    "supportsReplayHistory": true,
    "supportsApprovals": false,
    "supportsHeartbeat": false,
    "supportsInteractiveQuestions": false,
    "supportsStructuredQuestionResponse": false
  }
}
```

## Available Models

Fetched live via `agy models` (60 s cache). Each `/models` entry carries
`selector` (the slug), `displayName` (label), and `thinkingLevels` derived from
catalogue siblings. When `agy models` cannot run, a small static fallback list
is served.

## Goal Function (contract 1.38.0)

`agy` has no native goal, so antigravity goals are **fully server-owned** — no
mod, no CLI cooperation:

- `POST /api/v1/sessions/:id/goal {action:"start", objective, verifyCommand?, maxTurns?}`
  arms a control record under `~/.pi-web-ui/antigravity-sessions/goal-control/<sessionId>.json`
  and dispatches a goal start prompt through the normal prompt pipeline
  (queued transparently when a turn is already running).
- A turn-driven sweeper (`AGY_GOAL_SWEEP_MS`, default 15 s) verifies each
  **completed** turn: with `verifyCommand`, exit 0 means achieved
  (`verification.status:"passed"`); without one, the goal prompts ask the model
  to end its reply with exactly `GOAL_STATUS: ACHIEVED`
  (`verification.status:"self_reported"`). Unmet turns get a continuation
  prompt until `maxTurns` (default/cap 100) is exhausted → `failed`/`budget`.
- `pause` disarms the sweeper (the in-flight turn still settles); `resume`
  re-arms and dispatches one continuation; `clear` retires the record.
- `/goal <objective>` / `/goal pause|resume|clear|status` typed at the prompt
  boundary (HTTP `POST /prompt` or the web-UI message box) is intercepted as
  goal control and never reaches the model — it resolves even while the
  session is busy. `/goal --verify "npm test" <objective>` arms with a verifier.
- Projections, `goal_state`/`goal_end` broker events and the browser GoalPanel
  (pause/resume/clear buttons) behave exactly as on the other runtimes.

## Frontend

- `NewSessionModal` shows an Antigravity button (violet theme) when
  `antigravity_available: true` arrives over WebSocket.
- Streaming compose is enabled for antigravity in **queue-only** mode: the
  composer shows a single "Queue — runs after the current turn" affordance;
  the steer option is deliberately absent (no mid-run join exists).

## Turn durability and failure visibility

A prompt (and a follow-up queue write) is persisted as a `running` turn before
it is handed to the agy process (RC1). Successes finalise `done` with real
`usage`, `numTurns`, `agyStatus`, and compact `tools` records; timeouts, stalls,
aborts, and process deaths finalise `error` with a non-empty body. Every
terminal path emits `agent_end`, so failures are visible on replay and can
trigger opted-in notifications.

Watchdogs (stream mode):
- **Hard ceiling** per turn: `antigravityPromptTimeoutMs` → SIGTERM. A runaway
  backstop (60 min), not a work limit; it starts when the turn becomes the head
  of the agy queue, so a queued follow-up is not charged for its wait. (It was
  10 min until 2026-10: 7 of ~39 live turns hit it, always mid-work.)
- **Stall**: no parsed stream events for `antigravityStallTimeoutMs` → SIGTERM.
  agy emits **nothing** between a tool step's `ACTIVE` and `DONE` updates
  (live-measured: `sleep 150` = one 151 s gap), so while a tool step is open the
  longer `antigravityToolStallTimeoutMs` applies instead; the short window still
  guards model silence.
- **Abort**: SIGTERM, consume agy's closing `result`, escalate to SIGKILL after
  a 5 s grace window. Reason comes from what WE sent (agy reports the same
  "timeout waiting for response" string for signals and print-timeout expiry).
- **Known pending work** (2026-11-22): agy holds the stream turn open in
  silence while its own command runs, and the wire shape differs by version:
  older builds **demote** a long `run_command` to a background task and print
  "Tool is running as a background task with task id: …", answer STARTED, then
  emit **nothing at all** until that task finishes; agy 1.5.14 prints **no such
  banner** and shows the command as a single `tool` step that arrives
  `state: ACTIVE` with no output, stays ACTIVE for the command's whole run, then
  `DONE` with the output (captured in
  `server/tests/unit/antigravity/fixtures/raw-wire-agy-1.5.14.jsonl`).
  Live-probed silent holds: 90 s, 60 s and 33 min. That silence means "still
  working", not "hung", so `AntigravityService.hasKnownPendingWork(sessionId)`
  answers true for **either** shape — a tracked background task with status
  `running` still inside `antigravityBackgroundWatchMaxMs`, or a tool step in
  flight in the current turn (`AgyStreamProcess.hasToolInFlight()`, ACTIVE and
  not yet DONE) — and the Internal API run watchdog's 15-minute idle rule defers
  instead of terminalising the run `TURN_STALLED` (`hasKnownPendingWork` wired
  through `createKnownPendingWorkPredicate` in `internal-api/server.ts`; only
  antigravity answers true). The stream stall clock already extends to
  `ANTIGRAVITY_TOOL_STALL_TIMEOUT_MS` (30 min) while a tool is open, so a silent
  tool is bounded there, and the hard turn ceiling, the background watch
  ceiling, the receipt `turnMaxMs` ceiling and user abort/delete all still end
  the turn. Nothing is synthesised or sent on the wire. Without a tracked
  running task or an in-flight tool (command finished, cancelled, timed out,
  no-activity run) both clocks behave exactly as before. Before this, a
  legitimate 33-minute background command was killed as a stall at the
  15-minute idle window, twice: once when only the stream clock was fixed, and
  again when the watchdog was taught only the background-task banner.
- Only a process that dies on its own (`process-exited`) retries within
  `antigravityMaxAttempts`, respawning with `--conversation`. A stall or ceiling
  timeout finalises the turn as an error and does **not** retry (a retry would
  double a 10–60 min wait); under a goal the sweeper's continuation is the
  retry, and it tells the model it was cut off.

## Turn-limit live validation (2026-10-10)

`scripts/live-validate-agy-ceiling.ts` drives the real `AntigravityService` and the
real `agy` with scaled-down windows (`tool-silence`, `hung-resume`, `goal-build`).
Results: with the old single window a healthy 60 s silent tool was killed as a stall
at 27 s; with the tool window it completed (75 s). A tool silent past the tool window
is still killed (46 s at a 40 s window). A prompt sent right after a cut-off used to
inherit the dying child's closing `interrupted` result (race, now closed: the process
is unusable from the SIGTERM) and now resumes the same conversation (`RESUMED-OK`).
A goal whose build step was cut twice recovered on the third continuation and
achieved; the cut-off note alone did not stop the model re-running the silent build,
so a cut-off still costs a provider-error strike (three pause the goal).
Live data behind the change (journal 28 Sep–10 Oct): 7 ceiling timeouts and 3 stalls
against 29 successful turns, successes ending at 6–8 min.

## Live Validation

agy has no conversation-data directory override, so Antigravity is excluded
from the disposable `--runtime all` matrix. Run the antigravity scenarios
against an explicitly authorised server (isolated antigravity-capable instance
or production with `--allow-production`); it touches the real `~/.gemini`
state:

```bash
npm run validate:live -- --socket <sock> --token-path <token> \
  --runtime antigravity --scenario <smoke|follow-up|session-info>
```

Stream-mode specific checks (L1–L11 in
`docs/plans/ANTIGRAVITY-JSON-STREAM-INTEGRATION-PLAN.md`): incremental
`text_delta` streaming, mid-turn follow-up queueing, model-slug echo in
`init.model`, loud model failures, abort/timeout behaviour, crash recovery with
`--conversation` resume, parallel sessions, Internal-API follow-up receipts,
and legacy-session resume.

## Native conversation stores: CLI vs desktop app

Antigravity keeps **two disjoint, identically-shaped conversation stores**:

- **agy CLI**: `~/.gemini/antigravity-cli/conversations/<uuid>.db` plus
  `~/.gemini/antigravity-cli/brain/<uuid>/.system_generated/logs/
  transcript.jsonl` / `transcript_full.jsonl` — this is where sessions spawned
  by this server (and direct `agy` CLI use) persist conversations.
- **Antigravity desktop app**: `~/.gemini/antigravity/conversations/<uuid>.db`
  plus `~/.gemini/antigravity/brain/<uuid>/...` and
  `~/.gemini/antigravity/annotations/<uuid>.pbtxt` — the desktop app never
  writes into the `-cli` root.

The databases share the same schema and the transcripts share the same event
format, so the native reader parses both unchanged. Native discovery and
adopt-native (contract 1.42.0) scan both roots (`ANTIGRAVITY_NATIVE_CONVERSATIONS_DIR`
and `ANTIGRAVITY_NATIVE_DESKTOP_CONVERSATIONS_DIR` override them, e.g. for
disposable validation servers), and `npm run debug:where -- <conversation-uuid>`
probes both stores when the registry misses and reports which surface owns the
conversation. A conversation started in one surface never continues in the
other.

## Authentication

`agy` uses the local user's Antigravity Google OAuth credentials from
`~/.gemini/antigravity-cli/`. **No API keys** — the server runs as the same OS
user that logged in with `agy`, and no credentials are read into this repo.

## Troubleshooting

Start with [`TROUBLESHOOTING.md`](./TROUBLESHOOTING.md) and:

```bash
npm run debug:where -- <session-id-or-runtime-session-id-or-path>

# Check binary + stream capability
agy --version
agy --help | grep -E "input-format|output-format"

# Free model probe (no quota): current effective model
agy -p /model

# Check auth
agy -p "Reply OK"

# Check live availability
TOKEN=$(cat ~/.pi-web-ui/internal-api-token)
curl -s --unix-socket ~/.pi-web-ui/internal-api.sock \
  -H "Authorization: Bearer $TOKEN" \
  http://localhost/api/v1/capabilities | python3 -m json.tool

# Session logs
journalctl -u pi-web-ui -f | grep -i antigravity
```

Related docs:
- [`TROUBLESHOOTING.md`](./TROUBLESHOOTING.md)
- [`ARCHITECTURE.md`](./ARCHITECTURE.md)
- [`CODEBASE-MAP.md`](./CODEBASE-MAP.md)
- [`docs/plans/ANTIGRAVITY-JSON-STREAM-INTEGRATION-PLAN.md`](./plans/ANTIGRAVITY-JSON-STREAM-INTEGRATION-PLAN.md)
