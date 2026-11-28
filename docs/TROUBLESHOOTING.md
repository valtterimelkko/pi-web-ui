# Pi Web UI Troubleshooting and Runtime Logs

> Start here when an agent needs logs, session-file locations, health commands, or the fastest path to a runtime-specific diagnosis.

## Session-ID evidence ladder

### Diagnosing an ownership fence (contract 1.45.0)

Symptom: a Pi session loads fine (GET /sessions/:id shows idle/healthy) but prompts hang or fail, goal actions answer `409 GOAL_ACTION_NOT_APPLIED`, or the API answers `409 SESSION_OWNED_BY_OTHER_RUNTIME` / `409 SESSION_FENCED`. The session is (or was) **fenced** by the auto-compact-75 ownership guard.

1. Search the service journal for `Ownership: conflict` over the session's **whole lifetime**, not just the incident window — the fencing decision is made when the server loads the session, which can be hours before the symptom appears:
   `journalctl -u pi-web-ui.service | grep 'Ownership: conflict' | grep <session-file-basename>`.
2. The conflict line names the owning pid and mode (e.g. `pid 1584977, tui` — a tmux/pi CLI). Check whether that pid is still alive; a dead pid means the session recovers automatically on the next prompt/goal/control (1.45.0: dispose→rehydrate, pins preserved). A live pid means you must stop that runtime or do an intentional `/autocompact75 handoff` + `/autocompact75 claim` transfer.
3. The lease itself lives at `${PI_SESSION_LEASE_DIR:-~/.pi/agent/session-leases}/<sha256(canonical-session-path)>.lease.json` and records `pid`, `pidStartIdentity`, `state` (`owned`/`handing_off`) and `mode`. A lease whose recorded `pidStartIdentity` no longer matches the pid's current `/proc` start ticks was left by a recycled pid — the server treats that owner as dead.
4. `GET /sessions/:id` exposes a display-only `ownership` snapshot (status/reason/ownerPid/ownerMode/leaseState) when the extension publishes it; `unknown` means the running extension predates the publication (pre-1.45.0 live extension) and the API will not gate.

When an operator gives you a session identifier, **do not start with `grep -R` from `/` or from the home directory**. The registry already maps the common identifier forms to the runtime-specific evidence. Use this sequence:

### 0. No identifier yet? Find the latest sessions first

If the problem starts from "what ran recently / where did that session go" rather than a given id, use the discovery reads (contract 1.30.0) before touching the ladder:

1. `GET /api/v1/sessions?limit=20` — the full registry (including ended sessions), newest-first; add `?runtime=pi,claude...`, `?since=<iso>`, `?cwd=` filters. The per-entry `source` field tells you browser vs Internal API vs natively-discovered origin, and `archived` mirrors the web UI archive state.
2. `GET /api/v1/sessions/native?limit=10` — direct-CLI sessions of the other runtimes that never entered the registry (claude `~/.claude/projects`, commandcode `~/.commandcode/projects`, opencode storage, antigravity conversation DBs), newest-first with native paths and previews. `runtime=pi` is refused on purpose: native pi sessions are auto-discovered into the registry.
3. Then feed the chosen session's id/path into step 1 below as usual.

A worked example of this flow exists on this host: the 30-day session retrospective
(regenerated 2026-09-02, metadata-only, one row per artefact with provenance and log
paths) at `~/.pi-web-ui/notes/SESSION-RETROSPECTIVE-2026-08-03_to_2026-09-02.md` — a
point-in-time artefact, useful as a recent-history starting point but regenerate with
the endpoints above for anything newer.

The web UI sidebar shows the same registry (30-day recent window, archived split) for human use. `npm run debug:where` remains the alias resolver once you have an identifier.

### 1. Resolve the identifier once

From the repository root:

```bash
npm run debug:where -- <internal-id|runtime-native-id|registry-path|conversation-id>
npm run debug:where -- --json <internal-id|runtime-native-id|registry-path|conversation-id>
```

The default locator is human-readable; `--json` emits bounded offline evidence
without prompt text or credentials. `debug:where` reads `~/.pi-web-ui/session-registry.json` and accepts:

| Identifier the operator may have | Registry field / runtime |
|---|---|
| Pi Web UI internal id | `entry.id` |
| Pi session path or Claude replay path | `entry.path` |
| Claude native session id | `entry.claudeSessionId` |
| OpenCode native session id | `entry.opencodeSessionId` |
| Antigravity conversation id | `entry.antigravityConversationId` |
| Command Code native session id | `entry.commandCodeNativeSessionId` |
| Devin native session id (e.g. `brass-akubra`) | `entry.devinNativeSessionId` |

Keep the resolved **internal id**, runtime, and any native id from the report. The internal id is the safest correlation key for diagnostics and run receipts. When no registry entry matches and the query is an Antigravity conversation UUID, the locator also probes both native Antigravity conversation stores on disk (agy CLI and desktop-app roots, contract 1.42.0) and reports which surface owns it together with the durable artefact paths — a desktop-app session id is findable this way even though it never entered the registry. If the session belongs to a disposable validation server, point the locator at that server's registry with `--registry <validation-dir>/session-registry.json`; use the validation server's printed socket/token and file roots for subsequent evidence calls. `--registry` changes the lookup file, not the helper's home-directory path hints, so for disposable runs treat the validation directory and the registry entry's actual `path` as authoritative.

### 2. Use the one-call live evidence bundle

If the Internal API is available, start with the compact evidence endpoint. It
accepts the same internal, path, and runtime-native identifier forms as the
locator and returns canonical identity, runtime/status metadata, exact source
locators, bounded process-local diagnostics, and a durable receipt summary:

```bash
SOCKET="$HOME/.pi-web-ui/internal-api.sock"
TOKEN="$(cat "$HOME/.pi-web-ui/internal-api-token")"
ID='<id-from-the-operator>'
ENCODED_ID="$(node -p 'encodeURIComponent(process.argv[1])' "$ID")"
curl -s --unix-socket "$SOCKET" \
  -H "Authorization: Bearer $TOKEN" \
  "http://localhost/api/v1/sessions/$ENCODED_ID/evidence" \
  | jq .
```

Use `?expand=diagnostics,transcript,screen,runs&limit=20` only when the
bounded default bundle is not enough. The default deliberately omits prompts,
raw transcript/JSONL bodies, tool payloads, and the global operational
snapshot. Diagnostics are process-local and reset on restart; follow the
returned durable locators when older evidence is required.

### 3. Read the cheapest useful transcript evidence

If the Internal API is available, prefer the read-only screen projection before raw JSONL or full history. It accepts the supported id forms and is deliberately shaped like the resting browser view:

```bash
SOCKET="$HOME/.pi-web-ui/internal-api.sock"
TOKEN="$(cat "$HOME/.pi-web-ui/internal-api-token")"
ID='<id-from-the-operator>'
ENCODED_ID="$(node -p 'encodeURIComponent(process.argv[1])' "$ID")"
curl -s --unix-socket "$SOCKET" \
  -H "Authorization: Bearer $TOKEN" \
  "http://localhost/api/v1/sessions/$ENCODED_ID/transcript?view=screen" \
  | jq .
```

Use the response's `sessionId` as the canonical internal id for the next calls. Choose the read path deliberately:

- `transcript?scope=visible_full` — complete bounded runtime-agnostic output for final evidence;
- `transcript?view=screen` — lowest-noise answer to **what the operator sees** (`scope=screen` is not valid);
- `transcript?scope=visible_recent` — compact progress/result reading only;
- `history` — only when replay/event reconstruction is the problem.

A completed receipt is lifecycle evidence, not proof of a substantive answer. On
contract `1.19.0+`, compare `receipt.outputEvidence.disposition` with the full
transcript: `text` means normalized assistant text was observed, while `no-text`
and `unknown` are non-conclusive. For a final-artifact claim, re-read the
receipt, session evidence, full transcript, and screen projection after the
configured bounded quiescence window; do not call a blank recent/screen view
transport loss without lower-layer corroboration.

### 4. Narrow diagnostics by correlation, not by text search

Session-scoped diagnostics use the canonical internal id. Add `runId` when a prompt response or receipt supplied one; add `requestId` when a request log supplied one:

```bash
CANONICAL_ID='<resolved-internal-id>'
ENCODED_ID="$(node -p 'encodeURIComponent(process.argv[1])' "$CANONICAL_ID")"
curl -s --unix-socket "$SOCKET" \
  -H "Authorization: Bearer $TOKEN" \
  "http://localhost/api/v1/sessions/$ENCODED_ID/diagnostics?minLevel=warn&limit=100" \
  | jq .

# Global diagnostics are still bounded; narrow them by run/request/component when known.
curl -s --unix-socket "$SOCKET" \
  -H "Authorization: Bearer $TOKEN" \
  "http://localhost/api/v1/diagnostics?runId=<run-id>&limit=100" \
  | jq .
```

The diagnostics ring and operational snapshot are process-local and reset on restart. A missing older line is not evidence that the event never happened; use the durable run receipt, transcript, notification ledger, or runtime-owned file when the time window is older than the ring buffer.

**Voice Mode questions** ("why did the talker say/refuse/send that?"): voice records are ordinary `VoiceMode`-component records in the same ring, correlated by `voiceTurnId`, with the browser-side speech decisions in the manual diagnostics bundle. Follow the Voice Mode section of [`OBSERVABILITY.md`](./OBSERVABILITY.md#voice-mode-observability) — one `voiceTurnId` query reconstructs the turn; the session-scoped route above will not match voice records (they carry `workerSessionId`, not the internal id).

### 5. Inspect the runtime-specific evidence printed by the locator

Only after the API-first checks, follow the report's runtime branch. It tells you whether to inspect Pi JSONL, the Pi-owned Claude replay file plus Claude-native JSONL, OpenCode APIs/logs, Antigravity JSONL/DB/`agy` logs, or the Command Code session record, normalized event journal, and per-session native home. For central logs, use a bounded time window and the correlation field:

```bash
sudo journalctl -u pi-web-ui --since '15 minutes ago' | grep -F -- "sid=$CANONICAL_ID"
```

With `LOG_FORMAT=json`, filter fields rather than grepping message text. With pretty logs, `sid=`, `run=`, `req=`, `rt=`, and `exec=` are the correlation suffixes. A repository-wide or home-directory-wide grep is a last resort for a known time/path, never the default session lookup strategy.

## UI unresponsive / backend event-loop overload

A fast public 302 proves only that Authelia answered; it does **not** prove the
Pi Web UI backend is responsive. Test the backend directly first:

```bash
curl --max-time 5 http://127.0.0.1:3456/api/v1/health
```

If that times out, inspect `journalctl -u pi-web-ui` for
`InternalApiEventBroker` payload warnings and `EventLoopShed` transitions, then
read authenticated `/api/v1/diagnostics` after recovery. Contract 1.31.0 exposes
`operational.pipeline.eventLoopLagMs` plus broker publish-byte, truncation and
coalescing counters. High lag with rising truncations/coalescing indicates a
runtime event storm; the broker should degrade `message_update` rendering while
preserving health and terminal/control events. Do not blame Caddy/Authelia from
the public redirect alone, and do not restart production without the owner's
fresh approval and active-turn/run-receipt pre-checks.

### Server OOM'd or restarted mid-turn (2026-09-05 class)

If the service restarted while one ordinary turn was running (V8 heap OOM in
`journalctl -u pi-web-ui` — look for `FATAL ERROR: Reached heap limit`), the
surviving evidence is the session JSONL plus the pre-crash
`[MultiSessionManager] Memory: heap=…MB/<limit>MB (limit)` log lines. Since
the WS-path memory robustness work: `message_update` frames are slim at the
source (no accumulated `partial`), slow browser consumers are closed 1013 with
`[Connection] Closed slow WebSocket consumer …` +
`pipeline.wsSlowClientsClosedTotal`, and heap pressure ≥ 80% of the real V8
limit arms memory-shed (`pipeline.memoryShedActive`, ids-only updates). On
reopening an interrupted session the client now receives an immediate
`stale_stream_reset` notice; already-applied work is in the transcript. If it
recurs, capture the counters above plus per-client queue metrics before any
further remediation — and check `pi-web-ui-oom-robustness-review-2026-09-05.md`
for the deferred-isolation triggers.

## Fastest Starting Points

Follow this order unless you already know the exact failing subsystem:

### Fastest API-first debugging for agents

When you have Internal API access, resolve the identifier once with the evidence ladder above, then use the smallest read that answers the question:

1. `GET /api/v1/sessions/:id/evidence` — one-call canonical identity, locators, bounded logs, and receipt summary
2. `GET /api/v1/sessions/:id/transcript?scope=visible_full` — complete bounded output for final evidence
3. `GET /api/v1/sessions/:id/transcript?view=screen` — read-only "what the user sees" projection
4. `GET /api/v1/sessions/:id/diagnostics` — correlated, secret-scrubbed session logs; narrow with `runId`, `requestId`, `runtime`, `component`, `since`, `minLevel`, and `limit`
5. `GET /api/v1/diagnostics` — bounded global logs plus the process-local operational snapshot
6. `GET /api/v1/sessions/:id/history` — lower-level replay/debug detail only if needed

This is often the most token-efficient route for LLM agents because it avoids driving the UI and avoids rediscovering log locations first. For a browser-only failure that reaches the React error screen, ask the operator to use **Copy diagnostics** or **Download diagnostics**; the privacy-safe browser ring is manual-only and is never uploaded automatically.

If the Internal API is unavailable:

1. **Find the session entry quickly**
   ```bash
   npm run debug:where -- <session-id-or-runtime-session-id-or-path>
   ```
   This reads `~/.pi-web-ui/session-registry.json` and prints the most relevant files and log commands for that session.

2. **Inspect the unified registry directly**
   ```bash
   jq '.' ~/.pi-web-ui/session-registry.json
   ```

3. **Tail the main server log**
   ```bash
   sudo journalctl -u pi-web-ui -f
   ```

4. **Check runtime health**
   ```bash
   curl http://localhost:<server-port>/api/health/ready
   curl http://localhost:<server-port>/api/config/validate
   ```

## Session Files and Log Sources

| Runtime / subsystem | Primary session / state files | Main logs | Notes |
|---|---|---|---|
| **Pi Coding Agent** | `~/.pi/agent/sessions/` | `journalctl -u pi-web-ui -f` | Worker processes are spawned by Pi Web UI. |
| **Claude runtime (Pi-owned replay store)** | `~/.pi-web-ui/claude-sessions/<internal-session-id>.jsonl` | `journalctl -u pi-web-ui -f` | Used for replay and Web UI history regardless of Claude backend mode. |
| **Claude native session state** | `~/.claude/projects/-<encoded-cwd>/<claudeSessionId>.jsonl` | `journalctl -u pi-web-ui -f` | Used by Claude Code itself for resume/follow-up state. |
| **Claude channel hook config** | `~/.claude/settings.json` | `journalctl -u pi-web-ui -f \| grep ClaudeChannel` | Relevant only when channel-backed Claude mode is enabled. |
| **OpenCode** | Registry metadata in `~/.pi-web-ui/session-registry.json`; transcript storage is OpenCode-owned | `journalctl -u opencode-serve -f` if separate service, otherwise the main service log | Pi Web UI does not own the full OpenCode transcript. |
| **Antigravity (agy)** | `~/.pi-web-ui/antigravity-sessions/<session-id>.jsonl` (Pi-owned JSONL turn log) plus per-turn logs under `~/.pi-web-ui/antigravity-sessions/agy-logs/`; goal-control ledger at `~/.pi-web-ui/antigravity-sessions/goal-control/<session-id>.json` (contract 1.38.0) | `journalctl -u pi-web-ui -f \| grep -i antigravity` | Each turn is one JSON line: prompt, response, model, conversationId (from the stream), and — stream turns since contract 1.37.0 — usage/numTurns/agyStatus/tools. Legacy rows may carry `rawStdoutLength`; `agy-logs/` holds historical text-mode run logs only. |
| **Antigravity conversation state** | agy CLI: `~/.gemini/antigravity-cli/conversations/<uuid>.db`; desktop app: `~/.gemini/antigravity/conversations/<uuid>.db` (SQLite, runtime-owned; disjoint stores with identical layout) | `agy --version`, `agy models`, `npm run debug:where -- <conversation-uuid>` | The conversation UUID in the JSONL must match a `.db` file in one of the two roots for continuity to work. CLI-spawned sessions land in the `-cli` root; desktop-app conversations never enter the CLI store. Native discovery and adopt-native (contract 1.42.0) scan both roots, and `debug:where` probes both for unmatched conversation UUIDs. |
| **Command Code (Pi Web UI-owned)** | `~/.pi-web-ui/command-code/sessions/<internal-id>.json` (session record) and `~/.pi-web-ui/command-code/events/<internal-id>.jsonl` (normalized event journal, the replay source) | `journalctl -u pi-web-ui -f \| grep -i commandcode` | Journal survives API session deletion (`nativeTranscriptRetained`); the record and native home do not. |
| **Devin (ACP)** | `~/.pi-web-ui/devin-sessions/<internal-id>.jsonl` (Pi-owned JSONL turn log); native store `<DEVIN_HOME>/.local/share/devin/cli/sessions.db` (SQLite, runtime-owned — READ-ONLY access only) and CLI logs under `<DEVIN_HOME>/.local/share/devin/cli/logs/` | `journalctl -u pi-web-ui -f \| grep -i devin`, `devin --version`, `devin models list --format json` | Each turn is one JSON line: prompt, response, model, native session id (`devinNativeSessionId`, e.g. `brass-akubra`), usage, stopReason, tools. Resume works through `session/load` on respawn; a disabled gate (`DEVIN_ENABLED!=true`) refuses creation with 503. |
| **Command Code native transcripts** | `~/.pi-web-ui/command-code-native-home/<internal-id>/.commandcode/projects/<encoded-cwd>/<nativeId>.jsonl` for server-spawned sessions; `~/.commandcode/projects/<encoded-cwd>/<nativeId>.jsonl` for plain `cmdc` CLI runs (plus `.meta.json`/`.checkpoints.jsonl` siblings) | — | cwd encoding joins path segments with dashes and strips dots (`/root/pi-web-ui` → `root-pi-web-ui`). Server default from `commandCodeNativeHomeDir` in `server/src/config.ts`; `COMMAND_CODE_NATIVE_HOME_DIR` overrides. |
| **Notification layer** | `~/.pi-web-ui/notifications/` | `journalctl -u pi-web-ui -f`, `GET /api/v1/notifications` | Contains opt-ins, durable outbox/status ledger, and `ingress/` terminal-client spool. |
| **Unified registry** | `~/.pi-web-ui/session-registry.json` | `journalctl -u pi-web-ui -f` | Cross-runtime source of truth for sidebar metadata. |
| **Internal API** | `~/.pi-web-ui/internal-api.sock`, `~/.pi-web-ui/internal-api-token` | `journalctl -u pi-web-ui -f` | Useful when debugging local consumers of the backend API. |

## General Commands

### Systemd / process control

```bash
sudo systemctl status pi-web-ui
sudo systemctl restart pi-web-ui
sudo journalctl -u pi-web-ui -f
```

If OpenCode runs as its own service:

```bash
sudo systemctl status opencode-serve
sudo journalctl -u opencode-serve -f
```

Do not configure `pi-web-ui.service` with `Wants=opencode-serve.service` or `After=opencode-serve.service` unless Pi Web UI is explicitly changed to attach-only mode. Pi Web UI normally manages `opencode serve` itself. A separate `opencode-serve.service` on the same port can restart-loop with `ServeError: Failed to start server. Is port 4097 in use?` and may fill `/tmp` with OpenCode/Bun `.fb*.so` files.

Quick check for this failure mode:

```bash
systemctl show opencode-serve.service -p LoadState -p ActiveState -p UnitFileState -p NRestarts
systemctl show pi-web-ui.service -p Wants -p After
find /tmp -maxdepth 1 -name '.fb*.so' | wc -l
```

### Runtime health endpoints

```bash
curl http://localhost:<server-port>/api/health/live
curl http://localhost:<server-port>/api/health/ready
curl http://localhost:<server-port>/api/config/validate
```

### Session registry inspection

```bash
jq '.' ~/.pi-web-ui/session-registry.json
```

## Internal API orchestration debugging

Use this section when you are driving Pi Web UI programmatically over the Unix
socket rather than through the browser.

### Check the socket and token first

```bash
ls -l ~/.pi-web-ui/internal-api.sock
ls -l ~/.pi-web-ui/internal-api-token
TOKEN=$(cat ~/.pi-web-ui/internal-api-token)
npm run internal-api:wait
```

A missing socket for a few seconds during restart is normal. The readiness helper
waits for the expected API identity. If the enabled server remains up without an
Internal API, treat startup as failed and inspect the journal for socket ownership,
permission, or binding errors.

### Check runtime capabilities before dispatch

```bash
curl -s --unix-socket ~/.pi-web-ui/internal-api.sock \
  -H "Authorization: Bearer $TOKEN" \
  http://localhost/api/v1/capabilities | python3 -m json.tool
```

### Recommended orchestration-debug flow

1. `GET /api/v1/capabilities` — confirm runtime availability and feature flags
2. `GET /api/v1/diagnostics` — fast sanity check before deeper digging
3. `POST /api/v1/sessions` or `/sessions/batch` — create child sessions
4. `POST /api/v1/sessions/:id/prompt` — dispatch work
5. `GET /api/v1/sessions/:id/events?mode=snapshot` — bounded read of recent events (**always terminates**; the bare `/events` endpoint is an unbounded SSE stream whose heartbeat defeats idle timeouts — never call it from a shell command or tool call that waits for the body, add `?timeout=<ms>` if you need a bounded stream)
6. `GET /api/v1/sessions/:id/wait` — wait for completion without polling loops in your own code
7. `GET /api/v1/sessions/:id/transcript` — extract child results in a runtime-agnostic form
8. `GET /api/v1/sessions/:id/transcript?view=screen` — fetch the UI-faithful view when you need operator-visible state
9. `POST /api/v1/sessions/:id/transfer` — hand child context back into another session

### Which read path should you use?

- `GET /api/v1/sessions/:id/transcript` — best default for runtime-agnostic result reading
- `GET /api/v1/sessions/:id/transcript?view=screen` — best when you need what the user sees by default
- `GET /api/v1/sessions/:id/history` — best for replay/debug reconstruction
- `GET /api/v1/sessions/:id/diagnostics` — best for correlated backend/log context

### Run receipt stuck in `started` or `queued`

Fetch `GET /api/v1/runs/:runId`, then compare it with
`GET /api/v1/capacity`. `activeTurns` shows current admission occupancy and
`stalledRuns` counts watchdog-terminalised runs. A healthy current server
bounds every accepted run with an idle timeout and an absolute ceiling; a
stalled run terminalises as `failed` / `TURN_STALLED`. Its execution permit
remains held until the runtime adapter confirms quiescence; unresolved cessation
becomes quarantined capacity debt after the bounded drain window, not a free
slot. A joined-steer receipt has no separate execution permit and cannot abort
the underlying turn merely because that observer stalled.
If an old receipt remains nonterminal beyond both configured bounds, record its
`runId`, session evidence, server version, and diagnostics—it predates or
bypassed the watchdog and must not be treated as successful work.

### Important Claude caveat

For **Claude channel-backed sessions**, `GET /api/v1/sessions/:id/events` can
be less reliable for parallel fan-out monitoring than it is for Pi, OpenCode,
and Antigravity. In practice this means:
- do not assume multiple Claude child sessions can all be watched over `/events` with the same reliability as OpenCode
- prefer `GET /sessions/:id/wait` + `GET /sessions/:id/transcript` as the safe fallback for Claude orchestration
- use `GET /sessions/:id/info` and `GET /sessions/:id/history` when you need additional diagnosis

### ID confusion to watch for

When correlating failures, distinguish between:
- **Internal session id** — Pi Web UI's `sessionId`
- **Runtime-native id** — e.g. Claude native session id or OpenCode `opencodeSessionId`
- **Registry path/file references** — stored in `~/.pi-web-ui/session-registry.json`

`npm run debug:where -- <id>` accepts the registry's internal id, path, Claude
native id, OpenCode native id, Antigravity conversation id, Command Code
native id, and Devin native session id. For Pi ids
missing from the registry, it also performs one exact filename glob under the
configured Pi session root. If that bounded fallback still reports no match,
the identifier may be stale or malformed; do not begin with a repository-wide
or home-directory-wide grep.

See also:
- [`INTERNAL-API.md`](./INTERNAL-API.md)
- [`INTERNAL-API-ORCHESTRATION.md`](./INTERNAL-API-ORCHESTRATION.md)
- [`LIVE-VALIDATION.md`](./LIVE-VALIDATION.md)

## Symptom: sixth pin rejected / retention capacity exhausted

If `POST /sessions` (human/UI), `POST /sessions/:id/control` (`pin`/`acquire_retention`), or evidence shows `SESSION_PIN_LIMIT` / `RETENTION_RESIDENT_CAPACITY_EXHAUSTED` on the **6th human pin** for a runtime:

1. Check per-runtime human pins vs source-owned leases in one call:
   ```bash
   curl -s --unix-socket ~/.pi-web-ui/internal-api.sock -H "Authorization: Bearer $(cat ~/.pi-web-ui/internal-api-token)" \
     "http://localhost/api/v1/sessions/<id>/evidence" | jq '.retention, .leases, .residency'
   # Evidence: retention.leases[] (owner, expiry), residency, plus human pin counts under maxPinnedSessions.
   ```
2. `GET /api/v1/sessions/:id/evidence` → `retention.leases[]` + `retention.latestExpiryAt` vs the five human slots — Internal API leases (`retention:{mode,ownerId}`), `watch:<id>`, and `watch-target:<id>` are **independent** and do not consume human pins. The legacy `internal-api:` control pin is now an expiring `internal-api:` claim (`2026-09-02`, `d617d4b`).
3. Per-runtime diagnosis: human pins are counted in `GET /api/v1/sessions` / UI sidebar counts; Command Code now enforces the same five-cap as the other runtimes.
4. Fix: release or wait for expiry of the oldest human pin, or use a source-owned `retention:{mode:"durable"|"resident", ownerId}` / watch claim for automation (released by exact `leaseId`). See [`INTERNAL-API.md`](./INTERNAL-API.md) (retention), [`RUNTIME-OVERVIEW.md`](./RUNTIME-OVERVIEW.md) (persistence table), and [`OBSERVABILITY.md`](./OBSERVABILITY.md) (capacity/evidence).

> **Cross-repo note:** the AgentOS board is a consumer of `GET /api/v1/sessions` (no Pi change required). Observed D19 quirks (board-side trust of `busy`/`lastActivity`, TTL feed) are board-side behaviour, not a contract break.

## Notification layer

### Useful checks

```bash
ls -la ~/.pi-web-ui/notifications
TOKEN=$(cat ~/.pi-web-ui/internal-api-token)
curl -s --unix-socket ~/.pi-web-ui/internal-api.sock \
  -H "Authorization: Bearer $TOKEN" \
  http://localhost/api/v1/notifications | python3 -m json.tool
```

### Typical symptoms

- **Bell toggle missing or always off in browser** → check `server/src/routes/notifications-web.ts`, cookie auth, and whether the session row has valid `runtime` + `sessionPath`.
- **Opt-in recorded but no Telegram message arrives** → verify `NOTIFICATIONS_ENABLED=true`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, and inspect delivery status/`lastError` via `GET /api/v1/notifications`.
- **Telegram message arrives but deep link is wrong** → verify `NOTIFICATIONS_PUBLIC_BASE_URL` matches the actual browser URL operators open.
- **Pending deliveries never clear after restart** → inspect `~/.pi-web-ui/notifications/` plus startup logs to confirm outbox rehydration and channel configuration.
- **`scripts/notify.sh` says `queued locally`** → the API did not become ready within its bounded wait; inspect `~/.pi-web-ui/notifications/ingress/` (directory `0700`, records `0600`) and wait for the next startup/periodic drain.
- **Explicit emit accepted but Telegram is absent** → `202` means durably queued, not delivered. Poll the response `statusUrl`/`Location`; check `lastError` and `NOTIFICATIONS_CHANNEL_TIMEOUT_MS`.
- **Two deploys/restarts overlap** → run the complete authorized operation under `npm run production:lock -- <command> [args...]`; lock contention exits `75` rather than interleaving.

## Pi Coding Agent Path

### Check first

- `server/src/pi/multi-session-manager.ts`
- `server/src/pi/pi-service.ts`
- `server/src/workers/worker-pool.ts`
- `server/src/workers/session-worker.ts`

### Useful commands

```bash
ps aux | grep "pi --mode rpc"
curl http://localhost:<server-port>/api/health/ready | jq '.workerStats'
curl http://localhost:<server-port>/api/health/workers
```

### Typical symptoms

- **Session stuck streaming** → inspect stale-stream reset logic in `multi-session-manager.ts`
- **Worker crash / dispose errors** → inspect `session-worker.ts` and crash logging
- **Pinned session confusion** → check pin state plus stale-stream behaviour; pinning prevents cleanup, not status reset
- **Compaction fails on Codex models** (`Summarization failed: … Model not found …`) → the old embedded-SDK session-ID patch was retired after OpenAI fixed the backend server-side; history and re-diagnosis guidance in [`PI-CODEX-COMPACTION-SESSION-ID.md`](./archive/PI-CODEX-COMPACTION-SESSION-ID.md)

## Claude Runtime

Claude sessions use the unified `sdkType='claude'` in the UI and registry, but the backend can run in three different modes:

1. **SDK backend** — `@anthropic-ai/claude-agent-sdk` query() with profile-resolved env (preferred when profiles are enabled)
2. **Legacy direct mode** — `claude -p` subprocesses (profile-aware or plain)
3. **Channel-backed mode** — Claude Code launched with the development channel plugin and PTY supervision

Read [`CLAUDE-BACKENDS.md`](./CLAUDE-BACKENDS.md) for architecture details and [`CLAUDE-PROVIDER-PROFILES.md`](./CLAUDE-PROVIDER-PROFILES.md) for profile setup and failure modes.

### Check first

**For SDK/profile sessions:**
- `server/src/claude/claude-sdk-service.ts`
- `server/src/claude/claude-profiles.ts`
- `server/src/claude/claude-sdk-event-adapter.ts`

**For legacy direct sessions:**
- `server/src/claude/claude-service.ts`
- `server/src/claude/claude-process-pool.ts`
- `server/src/claude/claude-history-replay.ts`

**For channel-backed sessions:**
- `server/src/claude/claude-channel-service.ts`
- `server/src/claude/claude-channel-process-manager.ts`
- `pi-claude-channel/server.ts`

### Useful commands

```bash
which claude
claude auth status --json
sudo journalctl -u pi-web-ui -f
sudo journalctl -u pi-web-ui -f | grep ClaudeChannel
sudo journalctl -u pi-web-ui -f | grep -i "profile\|ClaudeSdk"

# Live validation via a disposable Internal API server (no browser required).
# Start `npm run validate:server -- --dir "$VAL_DIR" --port 0` in another
# terminal, then pass its printed socket/token paths on every invocation.
npm run validate:live -- --socket "$VAL_DIR/internal-api.sock" \
  --token-path "$VAL_DIR/internal-api-token" \
  --runtime claude --scenario smoke
npm run validate:live -- --socket "$VAL_DIR/internal-api.sock" \
  --token-path "$VAL_DIR/internal-api-token" \
  --runtime claude --scenario channel-heartbeat

# Profile-specific validation (requires a disposable validation server)
npm run validate:claude-profiles -- --list
```

### Session files to correlate

- Pi-owned replay file: `~/.pi-web-ui/claude-sessions/<internal-session-id>.jsonl`
- Claude native session file: `~/.claude/projects/-<encoded-cwd>/<claudeSessionId>.jsonl`
- Channel hook config: `~/.claude/settings.json`
- Profile config: `~/.pi-web-ui/claude-profiles.json` (or path set by `CLAUDE_PROFILES_PATH`)

### Typical symptoms

- **Profile not appearing in model picker** → confirm `CLAUDE_PROFILES_ENABLED=true`, check startup logs for Zod errors, confirm profile `enabled: true`
- **Session creation fails with a profile** → check startup logs for `Invalid profile config` (a file still carrying a retired GLM profile is refused whole), then confirm the Claude Code login: `claude auth login`
- **Wrong model identity at runtime** → run the `sdk-model-identity` checks via `validate:claude-profiles`
- **Session lock / resume trouble** → inspect native Claude JSONL and `claude-process-pool.ts` (legacy direct only)
- **Tools stuck as running** → inspect replay JSONL and history reconstruction
- **Channel session appears idle too early or too late** → inspect PTY busy-state / idle detection in `claude-channel-process-manager.ts`
- **Auth expired** → `claude auth status --json`, then inspect channel auth-expiry handling or legacy subprocess error propagation
- **Live validation cannot connect** → check the disposable server's printed socket/token paths, run `npm run internal-api:wait`, and read `docs/LIVE-VALIDATION.md`; do not silently fall back to `~/.pi-web-ui/internal-api.sock` (that is production).

## OpenCode

### Check first

- `server/src/opencode/opencode-service.ts`
- `server/src/opencode/opencode-process-manager.ts`
- `server/src/opencode/opencode-client.ts`
- `server/src/opencode/opencode-event-adapter.ts`

### Useful commands

```bash
which opencode
curl http://localhost:<server-port>/api/health/ready | jq '.checks.opencode'
curl "http://localhost:<server-port>/api/models?sdkType=opencode"
```

### Typical symptoms

- **OpenCode unavailable** → verify service health and host/port alignment
- **Duplicate tool cards** → inspect `opencode-event-adapter.ts` deduplication
- **Context window shows 0** → inspect model metadata caching and startup timing
- **Permissions auto-approve unexpectedly during transfer** → inspect transfer dispatch special cases

## Antigravity (agy)

### Check first

- `server/src/antigravity/antigravity-service.ts`
- `server/src/antigravity/agy-stream-process.ts`
- `server/src/antigravity/agy-event-normalizer.ts`
- `server/src/antigravity/agy-event-types.ts`
- `server/src/antigravity/agy-models.ts`
- `server/src/antigravity/antigravity-session-store.ts`
- `server/src/antigravity/antigravity-history-replay.ts`

### Session files

```bash
# Pi-owned turn log (JSONL: one JSON object per line)
ls -la ~/.pi-web-ui/antigravity-sessions/
sed -n '1,5p' ~/.pi-web-ui/antigravity-sessions/<session-id>.jsonl
jq -c '.' ~/.pi-web-ui/antigravity-sessions/<session-id>.jsonl

# Runtime-owned conversation SQLite DBs (one per conversation UUID).
# Two disjoint stores with identical layout: the agy CLI root and the
# desktop-app root (no "-cli" suffix).
ls -la ~/.gemini/antigravity-cli/conversations/ ~/.gemini/antigravity/conversations/
ls -la ~/.gemini/antigravity{,-cli}/conversations/<conversation-uuid>.db

# agy CLI logs (native diagnostics)
ls -lt ~/.gemini/antigravity-cli/log/cli-*.log | head
tail -n 50 $(ls -t ~/.gemini/antigravity-cli/log/cli-*.log | head -1)
```

Desktop-app conversations live only under `~/.gemini/antigravity/` (plus the
brain transcript at `~/.gemini/antigravity/brain/<uuid>/.system_generated/logs/
transcript.jsonl` and `transcript_full.jsonl`, and annotations at
`~/.gemini/antigravity/annotations/<uuid>.pbtxt`). They never enter the pi-web-ui
registry on their own; adopt them with `POST /api/v1/sessions/adopt-native
{"runtime":"antigravity","nativeId":"<uuid>"}` or let `npm run debug:where --
<uuid>` locate them (it probes both stores when the registry misses).

Legacy text-mode sessions may also have `~/.pi-web-ui/antigravity-sessions/agy-logs/`
per-run logs (historical evidence only; the stream-json path does not create them).


### Useful commands

```bash
# Check agy binary and auth
agy --version
agy models
agy -p "Reply OK"

# Check runtime availability via Internal API
TOKEN=$(cat ~/.pi-web-ui/internal-api-token)
curl -s --unix-socket ~/.pi-web-ui/internal-api.sock \
  -H "Authorization: Bearer $TOKEN" \
  http://localhost/api/v1/capabilities | python3 -m json.tool

# Check models list
curl "http://localhost:<server-port>/api/models?sdkType=antigravity"
```

### Typical symptoms

- **agy not available** → `agy --version` fails; check `AGY_BINARY` env var (default: `/root/.local/bin/agy`)
- **Stream-json capability missing** (contract pre-1.37.0 behaviour) → `agy --help` must list `--input-format` and `--output-format`; upgrade the CLI (`agy update`).
- **Model not applied / turn errors with "invalid model selection"** → agy loud-fails unknown models with the valid list embedded in the error; rebind via control `set_model` with a slug from `/api/v1/models?runtime=antigravity`. Silent downgrades no longer exist.
- **Model forgets earlier turns** → the streamed `conversation_id` (persisted per turn and in the registry) must match a `.db` in `~/.gemini/antigravity-cli/conversations/`. A mismatch warning in the logs means agy silently started a fresh conversation (invalid stored id); the actual id is persisted automatically.
- **Turns stuck `running` / process died** → the service respawns with `--conversation` and retries; check the server log for `respawning`/`process exited`. A crashed turn finalises as an error turn — retry the prompt.
- **Turn ends immediately with `timeout waiting for response`** → this agy error string covers both the `ANTIGRAVITY_PROMPT_TIMEOUT_MS` ceiling and SIGTERM-initiated aborts; check whether the server (not a client) signalled the child, and the stall watchdog window (`ANTIGRAVITY_STALL_TIMEOUT_MS`).
- **Auth expired** → `agy -p "Reply OK"` will prompt to re-login; complete auth via `agy` interactively

## Command Code (`cmd`)

### Check first

- `server/src/command-code/command-code-service.ts`
- `server/src/command-code/command-code-session-store.ts`
- `server/src/command-code/command-code-event-journal.ts`
- `server/src/command-code/command-code-process-runner.ts`
- Canonical reference: [`COMMAND-CODE-INTEGRATION.md`](./COMMAND-CODE-INTEGRATION.md)

### Session files

```bash
# Pi Web UI-owned record + normalized event journal (replay source)
cat ~/.pi-web-ui/command-code/sessions/<internal-id>.json | python3 -m json.tool
jq -c '.' ~/.pi-web-ui/command-code/events/<internal-id>.jsonl | head

# Native CLI transcript of a server-spawned session (per-session home)
ls -la ~/.pi-web-ui/command-code-native-home/<internal-id>/.commandcode/projects/*/

# Native transcript of a plain `cmd` CLI session (operator's shared home)
ls -la ~/.commandcode/projects/<encoded-cwd>/<nativeId>.jsonl
```

The native id is `commandCodeNativeSessionId` in the registry; `npm run debug:where -- <any id form>` prints all of these paths resolved for a concrete session. cwd encoding joins path segments with dashes and strips dots (`/root/pi-web-ui` → `root-pi-web-ui`). Lifecycle: deleting a session through the API removes the record and the per-session native home but retains the event journal. A plain CLI session (run in a terminal, not through Pi Web UI) has no Pi Web UI record at all — find it directly under `~/.commandcode/projects/`.

### Useful commands

```bash
which cmd && cmd --version
curl http://localhost:<server-port>/api/health/ready | jq '.checks.commandcode'
curl "http://localhost:<server-port>/api/models?sdkType=commandcode"
```

### Typical symptoms

- **Runtime unavailable / not in picker** → `COMMAND_CODE_ENABLED=true` missing from the server env; check startup discovery logs.
- **Create fails with "cwd is outside the configured isolated workspace roots"** → the folder is outside `COMMAND_CODE_ALLOWED_CWD_ROOTS`; the folder picker is not constrained by the roots list, so this surfaces only at create time.
- **Model missing from the selector** → it is on the denylist or the catalogue is stale; run `npm run commandcode:refresh-models` (weekly automation runs on a systemd timer — `journalctl -u command-code-model-refresh.service`).
- **Session gone from the sidebar but evidence needed** → the event journal `events/<internal-id>.jsonl` survives API deletion; native transcripts under `command-code-native-home/` do not.
- **Freshly created session returns `SESSION_NOT_FOUND` on first prompt** → transient create/projection race observed on production; retry the prompt (a `GET /api/v1/sessions` in between also settles it).

## WebSocket / Frontend State

### Check first

- `server/src/websocket/connection.ts`
- `server/src/websocket/session-websocket.ts`
- `client/src/store/sessionStore.ts`
- `client/src/hooks/useWebSocket.ts`

### Useful checks

- Browser DevTools → Network → WS
- `session_info` modal in the UI for cwd, session file, model, and context usage
- `stream_activity` events for long-running Claude channel turns

## Auth / CSRF / Cookies

### Check first

- `server/src/security/auth.ts`
- `server/src/security/csrf.ts`
- `server/src/middleware/auth.ts`

### Typical symptom

- **Everything breaks after a server restart** → clients may need a refresh because CSRF tokens are memory-backed

## Drive Mode

Drive Mode is a shipped frontend feature, not just a historical plan. For the feature overview and key files, read [`DRIVE-MODE.md`](./DRIVE-MODE.md).

## Known skipped tests

None. Both the server and client Vitest suites are green with **zero** skipped
tests in the baseline.

The previously-skipped `dual-path-coexistence.test.ts` >
`should use channel path when channel is healthy` is now **enabled and
deterministic**. Its earlier flakiness was not a timer/sandbox issue: routing the
prompt through `ClaudeService` without a `channel` profile fell through to the
direct-CLI backend and spawned a **real `claude -p`** (real network → slow,
flaky, token cost). The test now drives the `ClaudeChannelService` directly with
the PTY/process-manager mocked, so the WS round-trip runs entirely against
`MockClaudeChannelServer` (runs in ~100ms, no real process).

## Client test suite

The **client** Vitest suite is green (0 failures). The earlier batch of
pre-existing client failures was multi-causal and has been resolved:

- `tests/unit/lib/jsonrpc-client.test.ts` — fixed the mock harness (the failing
  WebSocket mocks never suppressed the inherited auto-`open`; `runAllTimersAsync`
  fired the request-timeout before responses) **and** a real reconnection bug
  (`connect()` early-returned during reconnect because `attemptReconnect` pre-set
  state to `connecting`).
- `tests/unit/hooks/useSessionStream.test.ts` — the mock now answers the
  `initialize`/`prompt` JSON-RPC requests the hook awaits; also fixed two real
  hook bugs (the identity guard captured a render-time `''` instead of the active
  session, blocking every received event; and `handleTurnEnd` pushed a `null`
  message because the `setMessages` updater read `currentMessageRef.current` after
  it was nulled).
- `SessionItem` / `TransferConfirmationModal` — test mocks drifted from the
  components (missing `lucide-react` icons, `useWebSocket`/`getState`).
- `CollapsibleToolCard` / `VirtualizedMessageList` — assertions updated to match
  the intentional verbosity changes (cards auto-expand on completion; common
  tools are now shown as cards).

## Fast test loop for agents

Don't run the whole suite on every edit. Target a single file or test, and use
the machine-readable outputs to jump straight to failures. Commands below use the
`server` workspace; swap to `client`/`shared` as needed.

```bash
# One file (fastest iteration):
npx vitest run tests/unit/internal-api/error-codes.test.ts --root server
# One test by name (substring match across file path + test name):
npx vitest run -t "correlation id" --root server
# Restore full app logging while debugging a test:
VITEST_LOG=1 npx vitest run tests/unit/pi/multi-session-manager.test.ts --root server
# Per-test timing (per-file timing is already in the default summary):
npx vitest run tests/unit/claude/ --root server --reporter=verbose
```

- **Per-file timing** — the default reporter summary already prints
  `✓ tests/.../foo.test.ts (N tests) Xms` per file, so you can see which file to
  target. Add `--reporter=verbose` for per-test timing.
- **Machine-readable results** — every run also writes a JSON report to
  `server/test-results.json` (and `client/test-results.json`), git-ignored. It
  has `numTotalTests`/`numPassedTests`/`numFailedTests` and a `testResults[]`
  array whose `assertionResults[]` carry per-test `status` + `fullName` +
  `failureMessages`. Parse it to jump straight to the failing test.
- **Run the full suite** the proper way (fixtures resolve correctly):
  `npm run test --workspace=server` (cwd is the workspace). Run `npm test`
  (server + client) only at task completion / before commit.

## Real-timer waits in tests

Most `setTimeout` waits in the server suite are either **event-loop yields**
(`await new Promise(r => setTimeout(r, 0))`, ~free) or **real async-I/O settle
waits** that cannot be replaced by fake timers without breaking the test:

- `tests/integration/claude/channel-prompt-flow.test.ts`,
  `channel-permission-flow.test.ts`, `dual-path-coexistence.test.ts` — wait for
  a **real WebSocket** round-trip with a mock channel server (network I/O; fake
  timers cannot drive it). `dual-path-coexistence`'s channel-healthy case waits
  deterministically for the mock server to receive the prompt (via `vi.waitFor`)
  rather than sleeping.
- `tests/unit/opencode/opencode-service-goal.test.ts` (50/150ms) — wait for
  fire-and-forget `clearGoal`/`abort` **real fs + fetch** side-effects to settle.
  Inline `// Reason:` comments mark each.

Genuine internal-timing waits (polling/retry intervals that `vi.useFakeTimers` +
`vi.advanceTimersByTimeAsync` could drive) are preferred where they exist; the
`GET /sessions/:id/wait` timeout case in `session-routes-orchestration.test.ts`
already uses fake timers.

## Test output noise (`[Tag]` log lines)

Server and client tests suppress application `console.*` output by default so
that a failing test shows the assertion diff, not hundreds of `[Tag]` log lines
from the runtime (e.g. `[MultiSessionManager]`, `[ClaudeService]`). The
pass/fail count is never affected — only console output is filtered.

Restore full app logging when you need it:

```bash
VITEST_LOG=1 npx vitest run path/to/file.test.ts --root server
```

This works in `server`, `client`, and `shared`. Genuine test-framework output
(assertion diffs, thrown errors, the reporter summary) is never suppressed.

## Related Docs

- [`README.md`](../README.md)
- [`DEPLOYMENT.md`](../DEPLOYMENT.md)
- [`CLAUDE-BACKENDS.md`](./CLAUDE-BACKENDS.md)
- [`SHARP-EDGES.md`](./SHARP-EDGES.md)
- [`CODEBASE-MAP.md`](./CODEBASE-MAP.md)

## Unexplained restarts: what is instrumented, and one dead end (2026-09-14)

Four SIGKILLs occurred in one afternoon and the journal could not explain them.
**The cause was not identified** — the notes below record what was *ruled out* and
what instrument now exists, so the next occurrence is cheaper to diagnose.

What the evidence showed: `State 'stop-sigterm' timed out. Killing.` after
`TimeoutStopSec=30`, with **no** `Stopping pi-web-ui.service` line anywhere, no
`Shutting down...` from the app, and the service still serving requests
(prompts, client pings) right up to the kill. A clean SIGTERM to a disposable
server runs the graceful path and exits in ~2 seconds, so the shutdown code is
sound — the production stop is the anomaly.

Ruled out, with evidence:

- **Watchdog.** Zero watchdog events were ever logged. The `WATCHDOG=1` ping was
  nonetheless moved off the event loop (see `server/src/watchdog-policy.ts`),
  because a ping scheduled by the loop it watches cannot report that loop's
  death.
- **Event-loop stall.** The service was actively logging and answering at the
  moment of the stop.
- **The health probe** (`pi-web-ui-health-probe.timer`). It is alert-only by
  design and never restarts anything; all runs completed cleanly.
- **The model-catalogue refresh jobs.** They last ran ~11 h earlier and were not
  due for another six days.
- **The audio-regression worktree agent.** Isolated worktree; their child
  survived.

Instrument that now exists:

- `ExecStopPost` on the unit logs
  `pi-web-ui STOP OBSERVED code=... signal=... at <time>` — so every stop leaves
  a record **even when the app cannot write one**. Backups of the unit file are
  at `/root/.pi-web-ui/pi-web-ui.service.bak-*`.

Dead end — do not repeat it: **`dbus-monitor` cannot see `systemctl` calls made
by root.** Root `systemctl` talks to systemd's *private* socket
(`/run/systemd/private`), not the system bus, so bus monitoring is structurally
blind to it. Verified: a genuine `systemctl stop` produced no bus traffic at
all. Capturing the caller needs `LogLevel=debug` in `/etc/systemd/system.conf`
plus `daemon-reexec`, or an audit rule (`auditd` is **not installed** on this
host) — both of which are heavier than a diagnostic should be without the
owner's agreement.

### Update 2026-09-15 — narrowed, and now instrumented both ways

A second event of the same class occurred on 2026-09-15 08:30:26 (SIGKILL after
`TimeoutStopSec`, taking a disposable validation server, `npm exec tsx`, three
`esbuild` processes and four mid-turn orchestration children with it). Counting
every stop of this unit between 2026-09-14 and 2026-09-15 gives **seven** such
SIGKILLs, and one property separates all seven from every clean stop: the
`Stopping pi-web-ui.service...` line is **absent**. systemd only emits that line
when `unit_stop()` returns > 0, so its absence proves the stop did not come from
a stop job against a RUNNING unit.

That does **not** yet identify the cause. What it does is make the next event
classifiable: `ExecStopPre` now records that a stop was starting *before*
SIGTERM, the app records the signal synchronously before any `await`, and a
worker-thread backstop ends the process at 12s instead of letting systemd reach
30s. See [`PRODUCTION-STOP-ROBUSTNESS.md`](./PRODUCTION-STOP-ROBUSTNESS.md) for
the full correlation table, the ruled-out list, the timing ladder, and the
install and verification steps.
