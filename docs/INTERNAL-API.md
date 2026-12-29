# Pi Web UI — Internal Backend API

> **Purpose today:** a local-only automation API for **live validation**, local integrations, and early cross-runtime orchestration work.
>
> **Audience:** agents and developers building on top of Pi Web UI, especially when they need to validate behaviour against **real runtimes** rather than only against tests or browser mocks.

## Why this API exists

The Internal API started first as a practical development tool.

Its original purpose was to let coding agents and developers verify Pi Web UI changes **end-to-end against real runtime sessions** while building or troubleshooting the project.

That matters because many issues in a project like this only appear when a real runtime is actually involved:
- session creation that fails only against a live backend
- replay/history issues that only appear with genuine runtime event sequences
- tool rendering, follow-up, or approval behaviour that passes tests but breaks in real use

So the first value of this API was **live validation**.

That is still true today.

## What this API is also becoming

The same local API is now increasingly useful for two broader purposes:

1. **Local backend integration** — other trusted local applications can use Pi Web UI's backend as their backend
2. **Cross-runtime orchestration experiments** — one parent workflow can start recruiting child sessions from different runtime families through one integrated surface

Examples of the first category include:
- voice interfaces
- custom frontends
- Agent OS style tooling
- observer/monitoring layers
- local automation scripts

Examples of the second category are still emerging rather than fully productized. The long-term idea is that a parent workflow could coordinate multiple child sessions across different runtime/provider paths — for example a Pi-backed path, an OpenCode/GLM path, an Antigravity/Gemini path, and a Claude Code path — through one local API.

Important caveat: **that orchestration vision is real, but still work in progress.**

If you want the broader story behind that direction, read [`VISION.md`](./VISION.md).

> **Reading guide:** This file is the canonical **reference** for the Internal API. Tutorial and orchestration examples live in [`INTERNAL-API-QUICKSTART.md`](./INTERNAL-API-QUICKSTART.md), [`INTERNAL-API-RECIPES.md`](./INTERNAL-API-RECIPES.md), and [`INTERNAL-API-ORCHESTRATION.md`](./INTERNAL-API-ORCHESTRATION.md) — follow those for task-oriented flows and link back here for exact fields, statuses, and error codes. This file is intentionally kept as reference-only; it remains >2000 lines and a future slimming pass will move any remaining tutorial duplication behind links (see `DOCS-GOVERNANCE.md` "one file one class").

## What is Pi Web UI?

Pi Web UI is a custom-built browser interface around **five AI
coding-agent runtime paths** (Pi, Claude, OpenCode, Antigravity, and Command Code). It provides persistent chat sessions with real-time
streaming, tool-execution rendering, session history, and runtime management —
all behind a single unified sidebar.

Under the hood, each runtime slot exists for a different reason:

### The Runtime Paths

| Runtime family | What it uses | Why it exists |
|---|---|---|
| **Pi Coding Agent** | [Pi Coding Agent](https://shittycodingagent.ai/) via its SDK path | The native path. When models are available through the Pi model registry and you want extensions, custom tools, and the full Pi experience. |
| **Claude Code** | profile-driven SDK backend, legacy `claude -p`, **or** the channel-backed Claude Code path | Claude's monthly subscription does not allow external coding-agent harnesses to use Claude via the Anthropic API — Claude Code must be the agent environment. Pi Web UI therefore runs Claude Code directly, normalizes SDK messages, legacy NDJSON, or channel/plugin events into the common event model, and owns the replay/persistence layer so sessions survive restarts. Explicit profiles also let the same browser UI pick the Claude backend (SDK, direct CLI, channel) for a session; every profile is the native Claude subscription (the GLM/Z.ai profiles were retired in contract 1.72.0). |
| **OpenCode** | `opencode serve` HTTP/SSE backend | Z.AI's GLM models (via the coding-plan provider) currently recognise OpenCode as a valid coding-agent harness but not Pi. Rather than bypass this, Pi Web UI integrates with the OpenCode server backend, adapting OpenCode SSE events into the same common event model. The OpenCode backend owns transcript storage; Pi Web UI stores registry metadata and replay transforms. |
| **Antigravity** | `agy` stream-json persistent-process backend | Google Gemini via Antigravity CLI. Pi Web UI runs one warmed `agy --input-format stream-json --output-format stream-json` process per session, normalises its NDJSON events (streamed deltas, tool calls, real usage), and correlates the streamed `conversation_id` with agy-owned conversation SQLite DBs for continuity. |
| **Command Code** | single-gated `cmd -p --output-format json` subprocess | One direct subprocess per session with ordinary host networking, identical for browser and Internal API callers. Creation (contract 1.20.0) requires only a model id returned by `/models` and a cwd under `COMMAND_CODE_ALLOWED_CWD_ROOTS`; the legacy `invocationRole`/`commandCodeAttestation` fields are accepted and ignored. Callers cannot choose executable paths, argv, environment, auth paths, or native ids. Eligible models are the CLI's advertised catalogue minus a committed premium-model exclusion list; per-model effort selectors come from a committed table. MCP and disposable `--runtime all` remain intentionally excluded. |

All runtime paths are surfaced through a **unified session list** so the
runtime difference is transparent at the UI level — you create sessions,
switch between them, and see tool cards and message history the same way
regardless of backend.

### What the Web UI Offers

- **Create sessions** on any of the runtime paths with model selection
- **Real-time streaming chat** with message deltas, tool execution cards,
  thinking blocks, and agent state indicators
- **Session persistence** — sessions survive browser refresh, reconnect,
  and (for Claude and OpenCode) server restart
- **Session pinning** — protect long-running sessions from idle/timeout eviction
- **History replay** — previously sent messages and tool calls are restored
  when switching sessions
- **Model switching** — change models mid-session (runtime-dependent)
- **Session export** — export session transcripts to HTML
- **Session context transfer** — transfer the visible transcript of one session
  into another (including across runtimes)

### What the Internal API Adds

The Internal API takes all of the above backend functionality and exposes it
as a **local-only HTTP API** over a Unix domain socket. Other applications
running on the same machine can:

- **Create, list, and manage sessions** across all runtime paths
- **Send prompts** and receive answers (final text or full streaming events)
- **Discover available models** — always live, no restart needed
- **Share sessions with the web UI** — sessions created via the API appear in
  the browser sidebar in real time, and web UI sessions can be queried via
  the API

It does NOT duplicate the backend. It wraps the existing `ClaudeService`,
`OpenCodeService`, `AntigravityService`, and `MultiSessionManager` objects —
the same ones the web UI uses.

## Overview

### Key Properties

- **Contracted:** `GET /health` and `GET /capabilities` publish contract metadata (`pi-web-ui-internal-api`, `/api/v1`, the current contract version) so local consumers can detect the API surface they are using. See [`INTERNAL-API-CONTRACT.md`](./INTERNAL-API-CONTRACT.md) for the current version and its history.
- **Local-only:** The API runs on a Unix domain socket. It cannot be accessed
  over the network.
- **Auto-discovering models:** The `/models` endpoint queries live model lists
  from each runtime. New models appear immediately — no restart needed. Pi
  providers denied by the Internal API execution policy are intentionally
  omitted from this automation-facing list; the browser model list is separate.
- **Unified sessions:** Sessions appear in both the API and the web UI. You
  can create a session via the API, then open it in the web UI.
- **Auth:** A shared API key stored at `~/.pi-web-ui/internal-api-token`.
- **Trusted multi-client, not multi-tenant:** concurrent local agents may share this
  token, but any holder can inspect/control all sessions; there is no per-client
  RBAC or tenant isolation.
- **Broader than live validation:** the repo-owned `npm run validate:live`
  runner is one consumer of this API, but the same surface also exists for
  local automation and multi-agent orchestration.

### Primary use cases

- **Browserless live validation** — repo-owned runtime checks that confirm a real server/runtime path still works without opening the web UI. Validation should use a disposable validation server by default; targeting the running production Web UI requires explicit user permission and `--allow-production` in the validation CLI.
- **Local app integration** — voice chat, custom frontends, daemon processes, and other local tools that want to create sessions and send prompts.
- **Multi-agent orchestration** — parent agents spawning child sessions across Pi, Claude, OpenCode, and Antigravity, then monitoring, collecting, and transferring results.

### What this API is now good for

The current surface is strong enough for the full Tier-1 orchestration loop:
- discover runtimes and models
- create child sessions on different runtime paths

Command Code sessions are ordinary sessions once created: they are visible
through Internal API session/diagnostic/notification/receipt routes, and
Internal API transfer never creates or targets them. Browser transfer remains a
WebSocket-only surface.
- dispatch prompts
- monitor progress
- wait for completion
- read back child transcripts/results
- transfer context into another session
- aggregate usage and cost
- tear child sessions down

### Recommended docs by task

- Need endpoint reference → [`INTERNAL-API.md`](./INTERNAL-API.md)
- Need compatibility/versioning rules → [`INTERNAL-API-CONTRACT.md`](./INTERNAL-API-CONTRACT.md)
- Need orchestration workflow patterns → [`INTERNAL-API-ORCHESTRATION.md`](./INTERNAL-API-ORCHESTRATION.md)
- Need browserless runtime validation → [`LIVE-VALIDATION.md`](./LIVE-VALIDATION.md)

### Known limitations and caveats

- **Local consumers exist beyond the browser:** the API is intended for trusted same-machine tools, including Agent OS style tooling. Treat `/api/v1` as a contracted local integration surface rather than a private implementation detail.
- **Claude channel `/events` caveat:** for parallel Claude-child monitoring on
  the same host, `GET /sessions/:id/events` can be less reliable than it is
  for Pi, OpenCode, and Antigravity. For Claude fan-out workflows, prefer
  `/wait` + `/transcript` as the safe fallback.
- **Lineage gaps for unmanaged callers:** `parentSessionId` linkage exists
  (contract 1.34.0, extended by 1.54.0) and every managed caller is attributed —
  but a caller with no header, no correlatable bash call, and no session
  identity in its process ancestry (e.g. an external cron script) stays
  unlinked by design: linkage fails safe rather than guessing. A caller whose
  parent is a native CLI session outside Pi Web UI (e.g. a Claude Code parent)
  can name it explicitly since 1.63.0 — see [Native parent linkage (contract
  1.63.0)](#native-parent-linkage-contract-1630).
- **Run receipts are dispatch-scoped, not a queue:** every accepted Internal-API
  prompt has a durable `runId` and receipt, but Pi Web UI still does not expose
  a general-purpose job queue or scheduler. Use `GET /runs/:runId` for a
  detached run's state.
- **Pending approvals are backend-specific:**
  `GET /sessions/:id/approvals/pending` reports live Claude SDK
  `AskUserQuestion` requests; runtimes/backends without a synchronous pending
  surface return an empty list.
- **`/history` and `/transcript` serve different needs:** `/history` is closer
  to replay/event reconstruction; `/transcript` is the easier runtime-agnostic
  result-reading surface for agents.

## Validation safety boundary

The default socket (`~/.pi-web-ui/internal-api.sock`) belongs to the running production Web UI. Agents must not use it for live validation unless the user explicitly asked to validate against production. Normal validation flow is:

1. `npm run validate:server` to boot an isolated disposable server.
2. Pass its `--socket` and `--token-path` to `validate:live`, `validate:long-horizon`, or custom validation clients.
3. Do not stop, restart, redeploy, or reconfigure `pi-web-ui.service` as part of validation unless the user explicitly asked for production service control.

The Internal API remains available for trusted local orchestration, but validation tasks are special because they are expected to exercise real runtimes without disturbing the user's active UI or real session data.

### Private MCP consumer

The repository retains an **inactive experimental** stdio-only MCP consumer at
[`../packages/internal-api-mcp/`](../packages/internal-api-mcp/). It exposes a
closed seven-tool surface over this same Unix-socket contract; it does not add a
network listener or import runtime services. It is not launched by Pi Web UI and
has no installed persistent service. Its disposable ChatGPT/tunnel experiment
was shut down on 2026-08-12; production was never connected. See the canonical
[`MCP-SERVER.md`](./MCP-SERVER.md) guide for its lifecycle status, strict
schemas, validation evidence, shutdown record, and reactivation boundary.

## Connection

### Socket Path

```
~/.pi-web-ui/internal-api.sock
```

This is a Unix domain socket. Only processes running on the same machine can
connect. The socket file has `0600` permissions (owner read/write only).

Configure with `INTERNAL_API_SOCKET_PATH` env var.

### Authentication

Read the API token:

```bash
cat ~/.pi-web-ui/internal-api-token
```

Include it in every request as a `Bearer` token:

```http
Authorization: Bearer <token>
```

The token is auto-generated on first startup. Set `INTERNAL_API_KEY` to
override with a fixed value.

### Making Requests (Python)

```python
import socket, json

SOCKET_PATH = "/home/user/.pi-web-ui/internal-api.sock"
TOKEN = open("/home/user/.pi-web-ui/internal-api-token").read().strip()

def api(method, path, body=None):
    """Send an HTTP request over the Unix socket."""
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.connect(SOCKET_PATH)

    headers = f"{method} {path} HTTP/1.1\r\n"
    headers += f"Host: localhost\r\n"
    headers += f"Authorization: Bearer {TOKEN}\r\n"
    headers += "Content-Type: application/json\r\n"
    body_str = json.dumps(body) if body else ""
    headers += f"Content-Length: {len(body_str)}\r\n"
    headers += "\r\n"
    headers += body_str

    # For SSE streaming responses, use a proper HTTP client like httpx
    # This simple example works for non-streaming endpoints
    sock.sendall(headers.encode())
    response = b""
    while True:
        chunk = sock.recv(4096)
        if not chunk:
            break
        response += chunk
    sock.close()

    # Split headers from body
    parts = response.split(b"\r\n\r\n", 1)
    if len(parts) < 2:
        return None
    return json.loads(parts[1])

# Or with httpx (recommended for streaming):
# import httpx
# client = httpx.Client(transport=httpx.HTTPTransport(uds=SOCKET_PATH))
# client.headers["Authorization"] = f"Bearer {TOKEN}"
```

### Making Requests (Node.js)

```typescript
import { request } from 'http';

const SOCKET_PATH = process.env.HOME + '/.pi-web-ui/internal-api.sock';
const TOKEN = require('fs').readFileSync(
  process.env.HOME + '/.pi-web-ui/internal-api-token', 'utf8'
).trim();

function api(method: string, path: string, body?: object): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath: SOCKET_PATH,
      path,
      method,
      headers: {
        'Authorization': `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
      },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => data += chunk);
      res.on('end', () => resolve(JSON.parse(data)));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}
```

## API Reference

### Base URL

```
http://localhost/api/v1
```

(Over Unix socket, the `Host` header is irrelevant.)

---

### Health

```
GET /api/v1/health
```

No authentication required.

**Response:**
```json
{
  "status": "ok",
  "contract": {
    "name": "pi-web-ui-internal-api",
    "routePrefix": "/api/v1",
    "majorVersion": "v1",
    "contractVersion": "1.26.0",
    "stability": "beta",
    "contractDoc": "docs/INTERNAL-API-CONTRACT.md"
  },
  "runtimes": {
    "pi": "available",
    "claude": "available",
    "opencode": "available",
    "antigravity": "available"
  },
  "runtimeHealth": {
    "pi": { "enabled": true, "available": true, "backend": "native", "checkStatus": "ok", "checkedAt": "2026-07-18T12:00:00.000Z", "checkDurationMs": 1 },
    "claude": { "enabled": true, "available": true, "backend": "sdk", "checkStatus": "ok", "checkedAt": "2026-07-18T12:00:00.000Z", "checkDurationMs": 4 },
    "opencode": { "enabled": true, "available": true, "backend": "server", "checkStatus": "ok", "checkedAt": "2026-07-18T12:00:00.000Z", "checkDurationMs": 7 },
    "antigravity": { "enabled": true, "available": true, "backend": "stream-json", "checkStatus": "ok", "checkedAt": "2026-07-18T12:00:00.000Z", "checkDurationMs": 3 }
  },
  "uptime": 3600
}
```

`runtimes` is the backward-compatible availability projection. Use
`runtimeHealth` for the detailed per-runtime decision: a runtime can be
configured but disabled/unavailable while the server remains healthy. The
legacy top-level status is primarily a server/Pi-liveness compatibility signal;
use `/capabilities` before dispatching work to an optional runtime.

---

### List Models

```
GET /api/v1/models
GET /api/v1/models?runtime=claude
GET /api/v1/models?runtime=antigravity
GET /api/v1/models?runtime=devin
```

Models are always queried live — new models appear immediately. Each entry carries a `selector` field (since contract 1.26.0) whose value is exactly what `POST /sessions` accepts for that runtime — copy it rather than constructing `provider/id` strings yourself (`provider/id` for pi and opencode; the alias or `profile:<id>` form for claude; the native id for commandcode, antigravity and devin — the slug for antigravity, canonical since contract 1.37.0). Each model may include `thinkingLevels`, the runtime-resolved levels accepted by that concrete model. Devin entries carry additive `pricing {free, raw, costTier?}` / `isNew` / `isBeta` (contract 1.67.0, owner ruling 01: the whole catalogue is usable, pricing is information) and additive `family` / `familyName` (contract 1.69.0, lane D3): `family` is the base id the entry's level variants share (`swe-2-flash`), or the id itself when the model has no level axis; `familyName` is the display name without the level word (`SWE-2 Flash`). Callers wanting one choice per family group by `family` — the browser does exactly that. Do not infer model-specific `max` support from the coarse `reasoning` flag.

Pi model levels come from the Pi SDK catalogue. Claude's base `sonnet`, `opus` and `fable` aliases and the profiles that serve them advertise `max`; `haiku` keeps the legacy ceiling. A client should use the selected model's `thinkingLevels` before requesting `max`.

When Command Code is enabled, its entries are what the CLI advertises minus a maintained GOAT premium exclusion list (denylist, fails open); the observed CLI version is diagnostic rather than a readiness pin. Per-model `effortLevels`/`defaultEffort` come from the committed effort table (regenerate with `npm run commandcode:refresh-models`); a model without a table entry has no selector and stays runnable. Native `effort` is distinct from generic `thinkingLevel`. The runtime is excluded from MCP and disposable `--runtime all` validation.

**Query parameters:**

| Param | Values | Default |
|---|---|---|
| `runtime` | `pi`, `claude`, `opencode`, `antigravity`, or feature-gated `commandcode` | all |

**Response:**
```json
{
  "models": {
    "pi": [
      { "id": "claude-sonnet-4-20250514", "selector": "anthropic/claude-sonnet-4-20250514", "displayName": "Claude Sonnet 4", "provider": "anthropic", "thinkingLevels": ["off", "minimal", "low", "medium", "high", "xhigh"] }
    ],
    "claude": [
      { "id": "sonnet", "selector": "sonnet", "displayName": "Sonnet", "provider": "anthropic", "reasoning": true, "thinkingLevels": ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
      { "id": "opus", "displayName": "Opus", "provider": "anthropic", "reasoning": true, "thinkingLevels": ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
      { "id": "haiku", "displayName": "Haiku", "provider": "anthropic", "reasoning": true, "thinkingLevels": ["off", "minimal", "low", "medium", "high", "xhigh"] },
      {
        "id": "profile:claude-sonnet-sdk-subscription",
        "displayName": "Claude Sonnet — SDK subscription",
        "provider": "anthropic",
        "backend": "sdk-subscription",
        "claudeModel": "sonnet"
      }
    ],
    "opencode": [
      { "id": "glm-4-plus", "displayName": "GLM-4 Plus", "provider": "zai", "contextWindow": 128000 }
    ],
    "antigravity": [
      { "id": "Gemini 3.5 Flash (Medium)", "displayName": "Gemini 3.5 Flash (Medium)", "provider": "antigravity" }
    ]
  }
}
```

For Claude, automation clients can either:
- select a base alias such as `sonnet`, or
- select a specific profile via `model: "profile:<id>"` (every Claude entry is `provider: "anthropic"`, contract 1.72.0)

Profile-backed Claude entries include `backend` and `claudeModel` metadata. Since
contract `1.46.0` only SDK-backed (`backend: "sdk-subscription"`) profiles are
listed, and a bare alias is listed only when it resolves to a native SDK profile
— see [Claude backend execution policy](#claude-backend-execution-policy).

### Claude backend execution policy

Since contract `1.46.0` (operator decision 2026-09-25) the Internal API runs
Claude **only on the Claude Agent SDK backend** (`sdk-subscription`). It is
superior for automation: typed events, session lifecycle control, cancellation,
steering and `AskUserQuestion` callbacks. Direct CLI (`claude -p`, both the
legacy profile-less path and `cli-direct` profiles) and channel-backed Claude
are refused with HTTP `403` / `CLAUDE_BACKEND_NOT_ALLOWED`. The policy is fixed.
There is no env override.

- **Creation** (`POST /sessions`, `POST /sessions/batch`, transfer with
  `createNew` to `claude`) resolves the selection and fails closed before any
  session exists: an explicit non-SDK profile, a bare alias with no native SDK
  profile, a non-SDK default profile, or disabled profiles are refused. An
  unhealthy SDK backend never falls through to direct CLI. A created session
  that is not SDK-bound is discarded and never returned.
- **Execution** on an existing Claude session (prompt/follow-up/steer/detached,
  batch prompt, watch wake, goal dispatch, transfer into an existing target) is
  refused unless its prompts would actually route to the SDK. A live channel
  session, or an `sdk-subscription` entry on a server without the SDK service,
  is not SDK. The runtime dispatch boundary re-checks the policy, so nothing
  can reach a non-SDK backend.
- **Not affected:** the browser (WebSocket) keeps every Claude backend. Read
  paths (list, info, transcript, evidence, events), abort, pinning and
  model/thinking-level metadata changes stay available for any Claude session.
  Adopted native Claude CLI sessions can be observed but not prompted.

The allowed set is published at
`/capabilities.features.claudeBackendPolicy.allowedBackends`
(`["sdk-subscription"]`).

### Pi provider execution policy

The Internal API has an automation-only Pi-provider policy to prevent accidental
metered agent spend. `INTERNAL_API_BLOCKED_PI_PROVIDERS` defaults to empty —
since 2026-09-11 both previously blocked metered providers are intentionally
served: the direct `openai` provider and the OpenRouter gateway catalogue
surfaced in the Pi runtime are listed by this endpoint and Internal API sessions
may select `openai/…` and `openrouter/…` models. Operators can re-block any
exact provider id via the env override. Blocked providers are
omitted from this endpoint
and rejected with HTTP `403` / `PROVIDER_NOT_ALLOWED` before any Internal API
agent execution or model switch can reach the runtime. Enforcement covers
single/batch creation, existing browser-created sessions prompted through the
Internal API, prompt/follow-up/steer/detached/batch dispatch, and transfer
targets. The final Pi execution boundary is serialized with Pi model changes,
so a concurrent browser switch cannot race between the live-model check and
dispatch. Idempotent replay of an already accepted receipt remains a read of
existing evidence and does not dispatch again.

Provider matching is exact: `openai-codex` is the subscription provider and
remains available. This policy does not change the browser `/api/models` route,
browser WebSocket sessions, `/api/dictation` (including Drive Mode dictation),
or `/api/tts` read-aloud. Set the env value explicitly empty only when the
operator intentionally wants no Internal API provider restriction. The effective
list is published at
`/capabilities.features.piProviderPolicy.blockedProviders`.

For OpenCode, which providers appear is governed by the `OPENCODE_MODEL_PROVIDERS`
allowlist (default `zai-coding-plan,kilo,opencode`; set `all` for every
authenticated provider). API keys never pass through Pi Web UI — they live only
in OpenCode's own auth storage. See
[`OPENCODE-DIRECT-INTEGRATION.md`](./OPENCODE-DIRECT-INTEGRATION.md).

---

### Refresh runtime model catalogues

```
POST /api/v1/models/refresh
```

This endpoint has two explicit modes. The response contains public provider/model
**ids and metadata only — never credentials**.

| Selection | Behaviour | CLI / canonical doc |
|---|---|---|
| omitted or `runtime: "opencode"` (default) | warms the models.dev cache, then recycles the OpenCode backend when idle; recycling is deferred while a session is running | `npm run opencode:refresh-models`, [`OPENCODE-MODEL-AUTOMATION.md`](./OPENCODE-MODEL-AUTOMATION.md) |
| `runtime: "pi"` | fetches the public OpenRouter catalogue, caches it, registers it into the live Pi model registry when auth is available, and returns an ids diff | `npm run pi:refresh-models`, [`PI-OPENROUTER-MODEL-AUTOMATION.md`](./PI-OPENROUTER-MODEL-AUTOMATION.md) |

For OpenCode, the optional body fields are:

| Field | Type | Default | Description |
|---|---|---|---|
| `runtime` | `"opencode"` \| `"pi"` | `"opencode"` | Select the catalogue path; query `?runtime=pi` is also accepted |
| `warmCache` | boolean | `true` | Run `opencode models` to refresh the on-disk models.dev cache first |
| `recycle` | boolean | `true` | Recycle the OpenCode backend so it reloads the catalogue (skipped while sessions run) |

Examples:

```bash
# OpenCode (default)
curl --unix-socket ~/.pi-web-ui/internal-api.sock \
  -H "Authorization: Bearer $(cat ~/.pi-web-ui/internal-api-token)" \
  -H 'Content-Type: application/json' -X POST \
  -d '{"runtime":"opencode","warmCache":true,"recycle":true}' \
  http://localhost/api/v1/models/refresh

# Pi/OpenRouter
curl --unix-socket ~/.pi-web-ui/internal-api.sock \
  -H "Authorization: Bearer $(cat ~/.pi-web-ui/internal-api-token)" \
  -H 'Content-Type: application/json' -X POST -d '{"runtime":"pi"}' \
  http://localhost/api/v1/models/refresh
```

The response includes `runtime`, `providerCount`, `modelCount`, `diff`,
`snapshotPath`, and `generatedAt`. Pi additionally returns `registered`, which
is false when the public catalogue was cached but the Pi runtime has no
configured OpenRouter auth. OpenCode returns `503 OPENCODE_UNAVAILABLE` when
OpenCode is not installed or enabled.

---

### Create Session

```
POST /api/v1/sessions
```

**Request:**
```json
{
  "runtime": "claude",
  "cwd": "/home/user/myproject",
  "model": "profile:claude-sonnet-sdk-subscription",
  "retention": {
    "mode": "resident",
    "ttlSeconds": 7200,
    "ownerId": "attempt-123",
    "label": "agent-os:work-456"
  }
}
```

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `runtime` | string | **Yes** | — | `pi`, `claude`, `opencode`, `antigravity`, feature-gated `commandcode`, or feature-gated `devin` |
| `cwd` | string | No | `process.cwd()` | Working directory |
| `model` | string | No | runtime default | Model ID (from `/models`). For Claude, may be a base alias such as `sonnet` (always the newest version), an exact id such as `claude-opus-5-5` (that version only), or a specific profile entry such as `profile:claude-sonnet-sdk-subscription`; an unknown Claude model is refused with `400`; Command Code requires one exact discovered id: `qwen/qwen3.8-max` or `meta/muse-spark-1.2-contributor`. For Devin (contract 1.69.0, lane D3), a full variant id (`swe-2-flash-medium`) or a family base id (`swe-2-flash`) is accepted — see Devin model resolution below. |
| `thinkingLevel` | string | No | runtime default | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`; use the selected model's `thinkingLevels` from `/models` as the capability source. Not used by Command Code native effort. For Devin (contract 1.69.0, lane D3) the level is honoured at create time as a sibling-model swap; an unavailable level is a `400`. |
| `effort` | `low`, `medium`, `high`, `xhigh`, or `max` | Command Code only | model default | Native Command Code effort. Use only the selected model's `effortLevels` from `/models`; a model without a selector rejects any value. Unsupported values fail closed. |
| `retention` | object | No | — | Required source-owned lease. `durable` preserves recoverability without forcing runtime residency; `resident` additionally keeps the runtime loaded. Requires `ownerId`; optional `ttlSeconds` (default 24h, max 7d) and `label`. Creation rolls back if the guarantee fails. |
| `pin` | boolean | No | `false` | Legacy Internal API compatibility projection. Mutually exclusive with `retention`; does not consume a human Web UI pin slot. |
| `pinTtlSeconds` | number | No | `86400` (24h) | Legacy pin lifetime. Clamped to a hard max of 7 days. |
| `agentOsCapture` | `"enabled"` \| `"disabled"` | No | unspecified | Contract 1.47.0: per-session Agent OS capture opt-in. Stored on the registry entry, echoed in the create response (and in batch-create result items) and on `GET /sessions/:id`, and exported to per-session runtime subprocesses as `PI_WEB_UI_AGENT_OS_CAPTURE` — each only when set. Any other value is `400`. Omitted = unspecified: Agent OS then decides by origin (it skips capture for unspecified `internal-api` sessions unless its host-wide `AGENT_OS_CAPTURE_API_SESSIONS=1` is set). Pi Web UI only records and exports it; it never acts on it. Also accepted per entry by `POST /sessions/batch`. |
| `sessionClass` | `"validation"` | No | absent | Contract 1.65.0: the session's class, **recorded once at creation**. `"validation"` is the only storable value (any other value, including `"child"`/`"mine"`, is a `400` whose message names the rule); the server also derives `"validation"` from its own validation marker (`PI_WEB_UI_VALIDATION_MODE=true`). Absent = not validation. Never clearable or changeable after creation; `"child"` is derived from `parentSessionId` by readers. Echoed in the create response and on the list/detail/native surfaces. Also accepted per entry by `POST /sessions/batch` and by `POST /sessions/adopt-native` (where a registry entry is created). |
| `preflight` | object | No | — | Contract 1.53.0: dispatch preflight spec, `{paths?: string[], tools?: string[]}` (≤ 32 each). `paths` are absolute paths that must **exist**; `tools` are bare executable names that must be on the server `PATH`. On any failure the create is refused `400 PREFLIGHT_FAILED` with `failures[]` before a session exists or a model token is spent. The effective `cwd` is always preflighted (exists + directory + server-user writable) whether or not this field is sent. See [Dispatch preflight](#dispatch-preflight-contract-1530). |
| `profileId` | string | No | — | Claude-only explicit profile selector. Equivalent to `model: "profile:<id>"` but sometimes easier for automation clients. Supplying both forms with different ids is rejected. An explicit profile never falls back to another profile/backend when unavailable. Only SDK-backed profiles are accepted (contract 1.46.0). |
| `invocationRole` | `conductor-root` or `implementation-child` | Command Code only | — | Accepted and ignored (contract 1.20.0). Legacy field from the removed role machinery. Raw flags, environment, executable paths, and native ids are never accepted. |
| `commandCodeAttestation` | object | Command Code only | — | Accepted and ignored (contract 1.20.0). Legacy field from the removed role-attestation machinery; no longer required or verified. |

**Response (201):**
```json
{
  "sessionId": "a1b2c3d4-...",
  "sessionPath": "a1b2c3d4-...",
  "runtime": "claude",
  "model": "profile:claude-sonnet-sdk-subscription",
  "modelSelector": "profile:claude-sonnet-sdk-subscription",
  "executionInstanceId": "claude-sonnet-sdk-subscription",
  "cwd": "/home/user/myproject",
  "createdAt": "2026-04-28T12:00:00.000Z",
  "pinned": true,
  "pinnedUntil": "2026-04-28T14:00:00.000Z",
  "retention": {
    "leaseId": "2ad18d2e-2394-4e56-b6ee-3c26c8b89c0d",
    "mode": "resident",
    "ownerId": "attempt-123",
    "expiresAt": "2026-04-28T14:00:00.000Z"
  }
}
```

The maximum of five per runtime applies only to human Web UI claims. Internal API
and watch claims are independently owned and time-bounded. A required resident
lease failure returns a structured error and removes the unused session; it does
not return a half-created unretained success.

**Devin model resolution (contract 1.69.0, lane D3).** Devin bakes the reasoning level into the model id (`swe-2-flash-medium|high|max`), so create resolves model + level to one id before the session exists: a variant id plus `thinkingLevel` swaps to its sibling id (`swe-2-flash-medium` + `high` → `swe-2-flash-high`); a family base id (`swe-2-flash`, the id minus its trailing level token) resolves to `<base>-<level>` — the requested level, else `medium` when the family has it, else the family's lowest; an unavailable level is `400 INVALID_REQUEST` whose message names the available levels (never substituted); an axis-less model (`*-lightning`, a fusion id, a lone catalogue id) creates unchanged with `thinkingLevelNote` saying the model has no level axis. The create response's `model` is always the resolved id. Unknown ids pass through unchanged (the runtime refuses them at first use, as before). A level change on an existing session keeps swapping siblings via `POST /sessions/:id/control` `set_thinking_level` (409 while busy).

**Errors:**
- `400` — Missing `runtime` field
- `400` — `PREFLIGHT_FAILED`: the dispatch preflight refused the create (cwd/paths/tools); nothing was created (contract 1.53.0)
- `503` — Requested runtime not available

---

### Dispatch preflight (contract 1.53.0)

Children dispatched by orchestration parents kept failing on workspace problems
(missing working directories, referenced paths that were never created, tools
that are not installed). The preflight answers those questions **before any
runtime session exists and before any model token is spent**, with one
aggregated, deterministic report.

**What is checked**

| Check | When | Rule |
|---|---|---|
| `cwd` | always on `POST /sessions` and each batch entry | effective cwd (explicit `cwd` → validation default → server cwd) exists, is a directory, and is writable by the server user |
| `paths` | when `preflight.paths` is sent | each absolute path **exists** (existence only — no content reads; dangling symlinks count as missing) |
| `tools` | when `preflight.tools` is sent | each bare name resolves to an executable regular file on the server's `PATH` (the same environment the runtime child inherits) |

**Refusal shape (400 — single create and prompt dispatch only):**

```json
{
  "error": "Dispatch preflight failed: path '/root/missing' does not exist; tool 'rg' not found on PATH",
  "code": "PREFLIGHT_FAILED",
  "failures": [
    { "kind": "path", "item": "/root/missing", "problem": "does not exist" },
    { "kind": "tool", "item": "rg", "problem": "not found on PATH" }
  ]
}
```

Every failing item is listed (no short-circuit), so a parent fixes its whole
brief in one round trip. `failures[].problem` values: `does not exist`,
`not a directory`, `not writable by the server user`, `not accessible`,
`not found on PATH`.

**Batch envelope (POST /sessions/batch — never a top-level 400):** batch
answers `200` with the usual `{created[], createdCount, failedCount}` body; a
preflight failure is **nested per entry** —

```json
{
  "created": [
    { "index": 1, "success": false, "runtime": "pi",
      "error": { "code": "PREFLIGHT_FAILED",
                 "message": "Dispatch preflight failed: …",
                 "failures": [ { "kind": "cwd", "item": "/missing", "problem": "does not exist" } ] } }
  ],
  "createdCount": 0,
  "failedCount": 1
}
```

Good entries in the same batch still create (partial-success semantics
unchanged); `createdCount`/`failedCount` summarise the envelope.

**Semantics and limits**

- Ordering on creates: admission (`503`, server state, retryable) is evaluated
  first; preflight (`400`, caller error) after it, before any runtime call.
- Batch: preflight runs per entry after that entry's admission check; only the
  failing entry fails (partial-success semantics unchanged). Its result item's
  `error` carries `failures[]` alongside `code: "PREFLIGHT_FAILED"`.
- Prompt dispatch (`POST /sessions/:id/prompt`): the optional `preflight` field
  re-checks only that dispatch's declared paths/tools — the session cwd is not
  re-checked (it was validated at create). The check runs before any receipt,
  admission decision or runtime call. Malformed shape → `400 INVALID_REQUEST`.
- Tool lookups resolve on the **target runtime's child PATH** (correction 01):
  Antigravity spawns `agy` with `/root/.local/bin` prepended, so its preflight
  sees that prefix too; Pi (in-process), Claude (SDK spawn) and Command Code
  (allowlisted env passthrough) children see the server `PATH` unchanged.
- Bounds: ≤ 32 paths, ≤ 32 tools, paths ≤ 4096 chars; strict object — unknown
  keys are `400 INVALID_REQUEST`.
- The check is point-in-time: state can change between the probe and the
  runtime spawn (TOCTOU). It proves the workspace was valid at dispatch, not
  that it stays valid.

---

### List Sessions

```
GET /api/v1/sessions[?runtime=&limit=&since=&cwd=]
```

Returns the **full persistent session registry** — including long-dead sessions,
not just live ones. Liveness comes from the `busy` flag or a recent
`lastActivity`, never from mere presence in the list.

**Additive query filters (since contract 1.30.0):**

| Param | Meaning |
|---|---|
| `runtime` | Comma-separated subset of `pi,claude,opencode,antigravity,commandcode,devin` (e.g. `?runtime=pi,claude`). Junk values → `400 INVALID_REQUEST`. |
| `limit` | Integer 1–1000; caps the returned slice after filtering. |
| `since` | ISO 8601 timestamp or epoch milliseconds; keeps entries with `lastActivity >= since`. |
| `cwd` | Exact working-directory match (the web UI sidebar's cwd filter). |

Results are deterministically ordered **newest-first** by `lastActivity`. With
no params the response is unchanged from earlier contracts (same fields, now
plus the two additive fields below).

**Additive per-entry fields (since contract 1.30.0):**

- `archived` (boolean) — true when this session is archived (the web UI
  sidebar or the Internal API archive route; both write the same preferences
  store). See [Archive / Unarchive a session](#archive--unarchive-a-session-contract-1650).
- `source` — where the session came from, when known: `browser` (web UI
  WebSocket creation), `internal-api` (Internal API single/batch create),
  `native-discovered` (a pi CLI session found on disk by the SessionWatcher),
  or `unknown` (created before origin tracking existed — all pre-1.30.0
  entries). Use it to separate real work from smoke/validation sessions going
  forward.

**Additive per-entry field `sessionClass` (since contract 1.65.0):** the
session's class, recorded once at creation — `"validation"` when the caller
declared it or the server's validation marker derived it; absent = not
validation. `"child"` is never a stored or echoed value: derive it yourself
from the additive `parentSessionId` field. `GET /sessions/native` echoes
`sessionClass` on registry-known rows only.

**Additive per-entry field `nativeSessionId` (since contract 1.64.0):** the id
the runtime's OWN process and transcript run under, once the runtime has
reported it. Claude: the CLI session id (also the transcript filename under
`~/.claude/projects/…`) — present only after the first confirmed sighting,
because a freshly created session's registry `claudeSessionId` is still a Pi
Web UI-minted resume hint. Antigravity: the agy conversation id. OpenCode and
Command Code: their server-side session ids. Pi list items carry none (a pi
session's registry id IS its session id; the detail endpoint surfaces the
loaded agent session's id when resident). Use it as an exact join token to a
process or transcript row; absence means "first turn not yet confirmed".

**Response (200):**
```json
{
  "sessions": [
    {
      "sessionId": "a1b2c3d4-...",
      "sessionPath": "a1b2c3d4-...",
      "runtime": "claude",
      "executionInstanceId": "claude-sonnet-sdk-subscription",
      "cwd": "/home/user/myproject",
      "model": "sonnet",
      "modelSelector": "profile:claude-sonnet-sdk-subscription",
      "status": "idle",
      "messageCount": 14,
      "firstMessage": "Write a function that...",
      "createdAt": "2026-04-28T12:00:00.000Z",
      "lastActivity": "2026-04-28T12:05:00.000Z",
      "archived": false,
      "source": "internal-api",
      "nativeSessionId": "16226315-… (Claude CLI transcript id)"
    }
  ]
}
```

Example — the five most recently active real sessions, anything archived
excluded client-side:

```
GET /api/v1/sessions?limit=5
```

---

### Native (direct-CLI) session discovery

The registry covers sessions that ran through pi-web-ui (web UI or Internal
API) **plus every native pi session on the host** — the Pi SessionWatcher
auto-discovers pi CLI sessions from `~/.pi/agent/sessions` regardless of who
started them. Sessions started by calling the other runtimes' CLIs directly
never enter the registry. Since contract 1.30.0 a bounded, read-only scan
surfaces them:

```
GET /api/v1/sessions/native[?runtime=&limit=&since=]
```

- `runtime` — comma-separated subset of `claude,commandcode,opencode,antigravity,devin`
  (default: all five). `runtime=pi` is refused with an explanatory `400`:
  native pi sessions are already auto-discovered into the registry, so use
  `GET /api/v1/sessions?runtime=pi` instead.
- `limit` — integer 1–200, default 20 (applied after sorting).
- `since` — ISO 8601 or epoch-ms on file mtime.

The scan never mutates the registry. Each item carries the native artefact
path, mtime, size, best-effort working directory and a bounded first-message
preview, plus `knownInRegistry` / `registrySessionId` when the pi-web-ui
registry already tracks that native session:

```json
{
  "sessions": [
    {
      "runtime": "claude",
      "nativePath": "/root/.claude/projects/-root-agent-os/6c1119c1-....jsonl",
      "mtime": "2026-09-01T08:14:02.000Z",
      "size": 48213,
      "cwd": "/root/agent-os",
      "knownInRegistry": false,
      "preview": "fix the mirror resync chore"
    }
  ],
  "truncated": false,
  "scannedRoots": [{ "runtime": "claude", "root": "/root/.claude/projects", "considered": 131 }]
}
```

To read a discovered session's content, read the native artefact directly
(claude and commandcode JSONL are line-delimited JSON; opencode session files
are small JSON documents; antigravity items are SQLite conversation databases
— use the `agy` CLI for those; devin sessions live in one SQLite store,
read through this endpoint).

**Manual scan recipe (no API, works from any shell):**

| Runtime | Native store | Quick scan |
|---|---|---|
| pi | `~/.pi/agent/sessions/<cwd-slug>/*.jsonl` | `ls -t ~/.pi/agent/sessions/*/*.jsonl \| head` (already in the registry too) |
| claude | `~/.claude/projects/<encoded-cwd>/*.jsonl` | `find ~/.claude/projects -name '*.jsonl' -mtime -30 \| xargs ls -t \| head` |
| commandcode | `~/.commandcode/projects/<encoded-cwd>/*.jsonl` (plain CLI) and `~/.pi-web-ui/command-code-native-home/*/projects/...` (server-spawned) | `find ~/.commandcode/projects -name '<uuid>.jsonl' -mtime -30 \| xargs ls -t \| head` |
| opencode | `~/.local/share/opencode/storage/session/*/*.json` | `find ~/.local/share/opencode/storage/session -name 'ses_*.json' -mtime -30 \| xargs ls -t \| head` |
| antigravity | `~/.gemini/antigravity-cli/conversations/<uuid>.db` (+ `log/cli-*.log`) | `ls -t ~/.gemini/antigravity-cli/conversations/*.db \| head` |
| devin | `<home>/.local/share/devin/cli/sessions.db` (one SQLite store; read-only) | `devin models list --format json`; sessions list via `GET /api/v1/sessions/native?runtime=devin` |

Server-side log locations for anything the server itself recorded: run
receipts under `~/.pi-web-ui/run-receipts/` (pruned at 30 days + 1000 entries),
the service journal (`journalctl -u pi-web-ui`), and the per-session evidence
bundle (`GET /api/v1/sessions/:id/evidence`), which names the exact on-disk
sources for that session.

---

### Session adoption (contract 1.40.0)

Adoption links a session under a parent **after the fact** — the same
registry `parentSessionId` linkage and `child_dispatched` fan-out that
create-time linkage produces, but applied to an existing session. Linkage is
display-only metadata: it never moves transcripts, restarts runtimes, or
changes session ownership.

**Adopt a registered session** (the child already exists in the registry —
e.g. it was created without `parentSessionId`/`X-Parent-Session`):

```
POST /api/v1/sessions/:id/adopt
{"parentSessionId": "<parent>", "alias": "worker-1", "role": "db-migration"}
```

- The parent may also arrive via the `X-Parent-Session` header (header wins,
  same precedence as create; a registry id or session path is accepted).
- Since contract 1.63.0 the parent may be **native** — a session Pi Web UI does
  not host: send `parentKind: "native"` beside the BODY `parentSessionId` and
  the value is taken as an opaque native id (bare token, no paths), persisted
  as `parentSource: "declared"` with no `child_dispatched` fan-out. The marker
  is body-scoped with create-path precedence: a resolvable `X-Parent-Session`
  still produces a managed header adoption (mark ignored, full fan-out,
  response `parentSource: "header"`); an unresolvable header falls through to
  the marked body value; an unresolvable parent with no marked body keeps the
  `404 SESSION_NOT_FOUND`.
- `alias` becomes the child-card label; `role` is an advisory echo.
- Response: `{success, childSessionId, parentSessionId, runtime}` (plus
  `parentSource: "declared"` for a native-marked adoption or
  `parentSource: "header"` when the parent came from a resolvable header —
  the control-lane adopt response echoes the same field).
- The same operation is available as `POST /sessions/:id/control` with
  `{action: "adopt", parentSessionId}` (P1 control lane).
- Errors: `404 SESSION_NOT_FOUND` (child or parent unknown), `400
  INVALID_REQUEST` (missing parent identity, self-adoption, or an adoption
  that would close a parent cycle).

**Adopt a native CLI session** (discovered on disk, never registered — pulls
it into the registry as a linked child using the same bounded,
containment-checked resolution as the native scan):

```
POST /api/v1/sessions/adopt-native
{"runtime": "claude", "nativeId": "<uuid>", "cwd": "/root/proj", "parentSessionId": "<parent>"}
```

- `runtime` — one of `claude,commandcode,opencode,antigravity` (`pi` is
  rejected: native pi sessions are auto-discovered by the SessionWatcher).
- `nativeId` — bare artefact base name (claude/commandcode/antigravity UUID,
  opencode `ses_*`); path separators and `..` are refused.
- `cwd` — optional; narrows the artefact search to that project directory
  (cross-project fallback stays bounded) and seeds the registry `cwd`.
- Already-registered native ids are adopted in place (no duplicate entry);
  the response reports `adopted: "existing"` vs `"created"`.
- Errors: `404 NATIVE_SESSION_NOT_FOUND` (artefact not on disk), `404
  SESSION_NOT_FOUND` (parent unknown), `400 INVALID_REQUEST` (bad body).
- The browser UI exposes the same capability via `GET /api/sessions/native`
  and `POST /api/sessions/import-native` (Resume CLI Session modal); the
  Internal API remains the canonical contract surface.

---

### Archive / Unarchive a session (contract 1.65.0)

```
POST /api/v1/sessions/:id/archive
POST /api/v1/sessions/:id/unarchive
```

Archives or restores a session through the SAME web-UI preferences store the
browser sidebar writes (prefs-lock + last-writer-wins), so the existing
`archived` flag on `GET /sessions` items reflects the change immediately —
there is one archive state, not two. This is the verb the upcoming session
sweeper calls; until 1.65.0 only the cookie-authenticated browser path could
archive.

**Request body** (both routes): optional JSON object
`{ "updatedAt": <epoch-ms> }`. Absent, the server stamps `Date.now()`.
A caller-supplied `updatedAt` plays the browser LWW semantics: a stale
unarchive (older than the stored record) is rejected server-side and changes
nothing.

**Archive response (200):**
```json
{
  "ok": true,
  "sessionId": "a1b2c3d4-…",
  "archived": true,
  "archivedAt": 1760714000000
}
```

`archivedAt` is the epoch-ms dwell stamp the retention funnel keys on.
Idempotent: re-archiving an already-archived session succeeds and **keeps the
original stamp** (the grace clock never resets). Unarchiving clears both
`archived` and `archivedAt` (also idempotent) and returns
`{ ok, sessionId, archived: false }`.

**Guards (archive only; unarchive only restores visibility):**

- A **pinned** session refuses archive with `409 SESSION_PINNED` — a web-UI
  preferences pin or a live Internal API pin/retention lease. A pin is a
  deliberate protection an archive must never silently consume (the browser
  sidebar auto-unpins because a human clicked; an API caller gets the refusal
  and decides). Unpin first if the archive is intended.
- A session with a **live turn** refuses archive with `409 SESSION_BUSY`
  (same liveness predicate the sessions list uses). Retry once the turn ends.

**Errors:** `404 SESSION_NOT_FOUND`, `400 INVALID_REQUEST` (malformed body),
`409 SESSION_PINNED`, `409 SESSION_BUSY`.

---

### Session identifiers and read-path resolution

The registry carries several identifiers for one session. `sessionId` normally
means the Pi Web UI internal id, while `sessionPath` is the Pi session path or
Pi-owned replay path. Runtime-native identifiers may be a Claude native session
id, an OpenCode session id, or an Antigravity conversation id. The equivalent
locator commands are:

```bash
npm run debug:where -- <internal-id|runtime-native-id|registry-path|conversation-id>
npm run debug:where -- --json <internal-id|runtime-native-id|registry-path|conversation-id>
```

The default command preserves its human-readable report. `--json` emits
offline locator evidence only; it never includes prompt text, credentials, or
process-local logs. For the live one-call bundle, use
`GET /api/v1/sessions/:id/evidence`, which resolves all supported forms
and returns the canonical `sessionId` in its response. Control, diagnostics,
notification, and watch routes use the internal id; the run-receipt route uses a
`runId` and its receipt carries the canonical `sessionId`. Resolve the session id
first rather than guessing from a native id. See the evidence ladder in
[`TROUBLESHOOTING.md`](./TROUBLESHOOTING.md#session-id-evidence-ladder).

---

### Get Session Details

```
GET /api/v1/sessions/:sessionId
GET /api/v1/sessions/:sessionId/info
```

`/info` is the preferred endpoint for live validation and local automation.
Both endpoints now return enriched runtime metadata where available. For a profile-backed Claude session, session info/list `model` is the effective runtime model (for example `sonnet`) and `modelSelector` is the exact creation selector (`profile:<id>`); do not compare those as if they were the same identity category. The create response alone retains its historical selector echo in `model` for backwards compatibility.

**`nativeSessionId` semantics (since contract 1.64.0, correction).** The field
reports the id the runtime's OWN process and transcript run under. For a
Claude session it previously echoed the Pi Web UI registry session id
(duplicating `sessionId` — never the id the Claude process runs under); it is
now the CLI-confirmed session id, recorded mid-turn as soon as the runtime
reports it, and absent until then. Antigravity: the agy conversation id
(known from the init event). Treat absence as "first turn not yet confirmed",
not as an error.

**Pi create responses are truthful about the applied model (since contract 1.21.0, 2026-08-19; bare-id resolution since contract 1.26.0, 2026-08-25).** For `runtime: "pi"`, the create response's `model` is the model the session actually resolved to (`provider/model`), and `modelSelector` echoes the exact requested selector. Since 1.26.0 a bare id that matches exactly one advertised, unblocked model is resolved to its qualified selector and binds (with `fallbackApplied: false`); a bare id matching several advertised models fails with `422 MODEL_NOT_APPLIED` listing every candidate. Any other selector the runtime refuses or cannot apply fails with `MODEL_NOT_APPLIED` after cleaning up the half-created session — it never returns a session silently running a different model. Prefer copying the `selector` field from `/models` entries rather than constructing selectors.

**Pi model bindings are durable across rehydration (contract 1.33.0, 2026-09-03).** The create-time binding (model + thinking level) is persisted in the session registry, and control `set_model` / `set_thinking_level` update that stored binding (thinking level stores the clamped read-back value). When a dispatch finds the live session drifted from the stored binding — the Pi SDK restores history bindings only for sessions that already carry messages, so a session unloaded between create and dispatch (capacity eviction, server restart) rehydrates on the runtime default — the dispatcher re-applies the stored binding before the turn runs, publishes a `model_rebound` broker event (`data`: `intended`, `served`, `thinkingLevel`), and records the outcome on the run receipt: `servedModel` is the model actually bound at dispatch and `modelRebound` is `true` when a re-apply happened. A stored binding that can no longer be applied never falls back silently: an unresolvable model fails the run with `MODEL_NOT_APPLIED`, and a provider blocked by `INTERNAL_API_BLOCKED_PI_PROVIDERS` fails with `PROVIDER_NOT_ALLOWED` before the turn starts. Sessions created without a model keep the previous behaviour (the runtime default is their intended binding).

**Devin receipts carry `servedModel` (contract 1.68.0).** A `runtime: "devin"` run receipt records `servedModel` — the model id actually applied for that run. Devin applies the model per session through `session/set_config_option` (the spawn flag loses to Devin's config file), and the registry stores a model only after a successful set, so the registry binding — or `DEVIN_DEFAULT_MODEL` when the session has none — is exactly what the child serves on. `modelRebound` is always `false` for devin: there is no mid-flight rebind (a level change is a sibling-model swap between turns, plan D4).

**Response (200):**
```json
{
  "sessionId": "a1b2c3d4-...",
  "sessionPath": "a1b2c3d4-...",
  "runtime": "claude",
  "executionInstanceId": "claude-sonnet-sdk-subscription",
  "backendMode": "sdk",
  "nativeSessionId": "claude-native-id",
  "sessionFile": "/root/.pi-web-ui/claude-sessions/a1b2c3d4-....jsonl",
  "cwd": "/home/user/myproject",
  "model": "sonnet",
  "modelSelector": "profile:claude-sonnet-sdk-subscription",
  "claudeProfileId": "claude-sonnet-sdk-subscription",
  "claudeProfileBackend": "sdk-subscription",
  "claudeProviderId": "anthropic",
  "status": "idle",
  "messageCount": 14,
  "firstMessage": "Write a function...",
  "createdAt": "2026-04-28T12:00:00.000Z",
  "lastActivity": "2026-04-28T12:05:00.000Z",
  "pinned": false,
  "tokens": { "input": 500, "output": 200, "total": 700 },
  "cost": 0.003,
  "context": { "contextWindow": 200000, "used": 3200, "percent": 2 },
  "stats": {
    "userMessages": 8,
    "assistantMessages": 6,
    "toolCalls": 4,
    "toolResults": 4,
    "totalMessages": 22
  },
  "latestCompletion": {
    "source": { "runId": "run-uuid" },
    "capturedAt": "2026-04-28T12:05:00.000Z",
    "runtime": "claude",
    "completion": { "schema": "pi-completion/v1", "status": "done" }
  },
  "lastActivityAt": 1747744075000
}
```

**Errors:**
- `404` — Session not found

---

### Send Prompt

```
POST /api/v1/sessions/:sessionId/prompt
```

This is the main endpoint. It supports three verbosity levels that control
how much detail you receive.

**Request:**
```json
{
  "message": "Refactor this function to use async/await",
  "verbosity": "tasks",
  "mode": "prompt"
}
```

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `message` | string | **Yes** | — | The prompt to send |
| `verbosity` | string | No | `answers` | `answers`, `tasks`, or `full` |
| `mode` | string | No | `prompt` | `prompt`, `follow_up`, or `steer` |
| `detach` | boolean | No | `false` | Fire-and-forget: run the pre-flight checks, start the turn, and return `202 Accepted` immediately without waiting. The turn keeps running server-side; read results later via `/info` + `/transcript`. Only valid with `verbosity=answers`. See [Detached dispatch](#detached-fire-and-forget-dispatch). |
| `idempotencyKey` | string | No | — | Session-scoped key, 1–128 characters. A matching request reuses the existing run within the default 24-hour TTL; a different request with the same live key returns `IDEMPOTENCY_KEY_CONFLICT`. The raw key is never persisted. |
| `requireActiveTurn` | boolean | No | `false` | For `follow_up`, require a currently active turn instead of permitting idle promotion. Idle returns `409 SESSION_NOT_STREAMING`. |
| `preflight` | object | No | — | Contract 1.53.0: per-dispatch preflight, `{paths?: string[], tools?: string[]}` — declared paths must exist and declared bare tool names must be executable on the server `PATH` before the dispatch proceeds; otherwise `400 PREFLIGHT_FAILED` (with `failures[]`) and no turn starts. The session cwd is not re-checked. See [Dispatch preflight](#dispatch-preflight-contract-1530). |

You can also set verbosity via header: `X-Verbosity: tasks`.

`mode` is the requested operation; every successful prompt response/receipt also carries `dispatchMode`, the operation actually performed. In particular, idle `follow_up` is visibly promoted to `dispatchMode: "prompt"`.

| Mode | Meaning | Pi | Claude / OpenCode / Antigravity |
|---|---|---|---|
| `prompt` | Start a new turn | `409 SESSION_BUSY` if busy; else run | `409 SESSION_BUSY` if running; else run |
| `follow_up` | Deliver after the current turn | busy → queue via `followUp()` (Pi), or write-through into the live agy stdin stream (Antigravity, contract 1.37.0 — agy buffers it and runs it as the next turn); idle → **promote** to a new turn, `dispatchMode:"prompt"` | no queue exists → running → `409 SESSION_BUSY` with `Retry-After`; idle → new turn |
| `steer` | Interrupt the active turn | requires an active turn → idle gives `409 SESSION_NOT_STREAMING` | Claude SDK backend: joins the active turn at the next tool boundary (idle → `409 SESSION_NOT_STREAMING`; non-SDK backends and OpenCode → `UNSUPPORTED_OPERATION`; Antigravity → `409 SESSION_BUSY` — the agy stdin protocol has no mid-run join, use `follow_up` which queues natively). Contract 1.29.0; antigravity steer refusal per contract 1.37.0. |

`requireActiveTurn: true` turns the `follow_up` idle-promotion into `409 SESSION_NOT_STREAMING` on every runtime. Capability-gate runtime differences with `followUpSemantics`, `supportsSteerWhileBusy`, `supportsInteractiveQuestions`, and `supportsStructuredQuestionResponse` from `/capabilities`.

**Busy truth during Pi auto-compaction (contract 1.57.0).** While the SDK is auto-compacting (or branch-summarising), the session's manager status is already idle — agent_end settled it — but the runtime refuses every input. Compaction is therefore busy everywhere the Internal API derives busy truth: `GET /sessions/:id` reports `busy: true`, the sessions list and watch settlement agree, and every prompt mode (including steer and detached prompts) is refused before dispatch with `409 SESSION_BUSY`, a detail naming the compaction, and `Retry-After`. This closes the accepted-then-lost shape where a `202` was followed by a receipt failed `RUNTIME_ERROR` ("Cannot submit a prompt while compaction is in progress"). Retry after compaction completes; the session returns to ordinary idle/busy semantics.

**One Pi liveness predicate (correction 01).** Every Pi busy decision uses one predicate: manager `busy`/`streaming` status, the SDK's public `isStreaming` truth, or compaction. Extension-driven and browser turns hold the SDK without the manager's status moving, so manager-idle + SDK-streaming sessions are busy truth: a plain prompt is refused `409 SESSION_BUSY` instead of being rejected by the SDK after acceptance, and a `follow_up` is queued behind the live turn instead of being idle-promoted into a doomed new turn.

**`follow_up` requires a live turn on a busy Pi session (contract 1.57.0).** A follow_up is a queue acceptance whose queue drains only when the live turn ends. A busy state with no live runtime turn (the pre-start window before `agent_start`, or a stalled turn) would queue the message behind nothing. On a busy Pi session whose SDK does not report a live streaming turn, `follow_up` is refused with `409 SESSION_BUSY` (detail names the missing live turn; `Retry-After` set) instead of being accepted-then-stalled. Idle promotion and genuine behind-a-live-turn queueing are unchanged; the same refusal applies on the watch-wake dispatch path.

---

#### Verbosity: `answers` (default)

**Non-streaming.** Returns only the final assistant text after the turn
completes. The caller sees nothing while the agent works.

**Response (200):**
```json
{
  "sessionId": "a1b2c3d4-...",
  "runId": "7d7b1d9d-1a32-4c7a-9bd0-000000000001",
  "messageId": "msg_xyz",
  "content": "Here is the refactored function using async/await:\n\n```javascript\nasync function fetchData() {\n  const response = await fetch('/api/data');\n  return response.json();\n}\n```",
  "tokens": { "input": 150, "output": 80, "total": 230 },
  "cost": 0.001,
  "turnComplete": true,
  "mode": "follow_up",
  "dispatchMode": "prompt"
}
```

What is FILTERED OUT:
- Tool call start/update/end
- Agent start/end framing
- Turn start/end
- Thinking blocks
- Auto-compaction and auto-retry events
- System messages

Best for: voice chat, simple Q&A, any app that only wants the answer.

---

#### Verbosity: `tasks`

**Streaming (SSE).** Emits lightweight status headlines while the agent works,
plus the final answer text. Shows what's happening without raw tool details.

**Response:** `Content-Type: text/event-stream`

```
event: agent_start
data: {"type":"agent_start"}

event: task_status
data: {"type":"task_status","toolName":"Read","summary":"Reading config.json…"}

event: task_status
data: {"type":"task_status","toolName":"Bash","summary":"Running `npm test`…"}

event: task_status
data: {"type":"task_status","toolName":"Task","summary":"Delegating to architect…"}

event: message_start
data: {"type":"message_start","message":{"id":"msg_1","role":"assistant"}}

event: message_update
data: {"type":"message_update","message":{"id":"msg_1"},"text":"Here's the refactored code:..."}

event: message_end
data: {"type":"message_end","message":{"id":"msg_1"}}

event: agent_end
data: {"type":"agent_end","usage":{"input_tokens":150,"output_tokens":80}}

event: complete
data: {"sessionId":"a1b2c3d4-...","turnComplete":true}

event: done
data: {}
```

What you see:
- `X-Run-Id` response header identifies the durable run for this stream
- `task_status` events for each tool the agent runs (human-readable)
- `message_update` events with the assistant's text
- `agent_start`/`agent_end` for turn boundaries
- `error` events if something goes wrong

What is FILTERED OUT:
- Raw tool arguments and results
- Thinking blocks
- Auto-compaction/retry events

Best for: chat apps that want progress feedback without overwhelming detail.

---

#### Verbosity: `full`

**Streaming (SSE).** Every normalized event is streamed — tools, results,
thinking, everything. Identical to what the web UI sees.

**Response:** `Content-Type: text/event-stream`

```
event: agent_start
data: {"type":"agent_start"}

event: message_start
data: {"type":"message_start","message":{"id":"msg_1","role":"assistant"}}

event: message_update
data: {"type":"message_update","message":{"id":"msg_1"},"assistantMessageEvent":{...}}

event: tool_execution_start
data: {"type":"tool_execution_start","toolCallId":"tc_1","toolName":"Read","args":{"file_path":"config.json"}}

event: tool_execution_end
data: {"type":"tool_execution_end","toolCallId":"tc_1","toolName":"Read","result":"{\"port\": 3000}","isError":false}

event: message_end
data: {"type":"message_end","message":{"id":"msg_1"}}

event: agent_end
data: {"type":"agent_end","usage":{"input_tokens":200,"output_tokens":100}}

event: done
data: {}
```

Nothing is filtered. This is the raw agent event stream.

Best for: custom frontends that want full rendering control, debugging.

---

**Prompt errors:**
- `400` — Missing `message`, or prompt injection detected
- `404` — Session not found
- `409` — Session is currently busy (already streaming), or the idempotency key conflicts with a different request
- `500` — Runtime error during execution

---

### Run identity and receipts

Every prompt accepted by the Internal API receives a `runId`. Answers-mode
responses include it as a JSON field, detached responses include it alongside
`202 Accepted`, and streaming responses expose it in the additive `X-Run-Id`
header without changing the SSE event envelope.

Pi runs additionally carry the streaming tool-argument budget (contract
`1.48.0`): when the run's streamed tool-call arguments exceed
`PI_TOOL_ARGS_MAX_CALL_CHARS` (per tool call, default 65,536) or
`PI_TOOL_ARGS_MAX_TURN_CHARS` (per run, default 262,144), the turn is aborted
and the receipt terminates `failed` with `errorCode: "RUN_BUDGET_EXCEEDED"`.
The session stream carries a `tool_args_budget_exceeded` event with
`data.scope` (`"call" | "turn"`), `capChars` and `observedChars` just before the
aborted turn ends. Contract `1.50.0` (B3b) adds two more per-run budgets on
the same code: output tokens (`PI_RUN_BUDGET_MAX_OUTPUT_TOKENS`, default
1,000,000 — derived on the guard's real run boundary, where queued follow-ups
merge into one run — summed from `usage.output` at assistant `message_end`) and
streamed assistant bytes (`PI_RUN_BUDGET_MAX_STREAMED_BYTES`, default 4 MiB
since contract 1.56.0 — B3c re-sized it from 16 MiB by live measurement — live
over text/thinking/tool-call deltas). Breaches surface a
`run_budget_exceeded` event with `data.budget` (`"output_tokens" |
"streamed_bytes"`; B3a's event gains the additive `data.budget:
"tool_args"`), `cap` and `observed`. See
[`OBSERVABILITY.md`](./OBSERVABILITY.md#run-budgets).

```text
GET /api/v1/runs/:runId
```

The lookup returns the persisted receipt directly:

```json
{
  "runId": "7d7b1d9d-1a32-4c7a-9bd0-000000000001",
  "sessionId": "a1b2c3d4-…",
  "runtime": "claude",
  "executionInstanceId": "claude-sonnet-sdk-subscription",
  "model": "profile:claude-sonnet-sdk-subscription",
  "status": "completed",
  "acceptedAt": "2026-07-15T12:00:00.000Z",
  "startedAt": "2026-07-15T12:00:00.100Z",
  "agentEndAt": "2026-07-15T12:00:03.000Z",
  "terminalAt": "2026-07-15T12:00:03.000Z",
  "tokenUsage": {
    "scope": "run",
    "source": "commandcode-terminal-result-v1",
    "input": 120,
    "output": 80,
    "total": 200
  },
  "outputEvidence": {
    "policyVersion": "run-output-v1",
    "source": "normalized-events-v1",
    "assistantMessages": 1,
    "assistantTextBlocks": 1,
    "assistantTextChars": 42,
    "toolCalls": 2,
    "disposition": "text"
  },
  "liveness": {
    "activityPolicyVersion": "run-activity-v1",
    "idleTimeoutMs": 900000,
    "absoluteTimeoutMs": 21600000,
    "lastEligibleActivity": {
      "eventType": "agent_end",
      "occurredAt": "2026-07-15T12:00:03.000Z",
      "observedAt": "2026-07-15T12:00:03.005Z"
    },
    "terminalObservations": [{
      "type": "agent_end",
      "occurredAt": "2026-07-15T12:00:03.000Z",
      "observedAt": "2026-07-15T12:00:03.005Z",
      "origin": "runtime_or_adapter",
      "late": false
    }],
    "cessation": {
      "state": "unconfirmed",
      "basis": "terminal_signal",
      "observedAt": "2026-07-15T12:00:03.005Z"
    }
  },
  "idempotencyExpiresAt": "2026-07-16T12:00:00.000Z"
}
```

For Command Code receipts, `effort` is the canonical next-turn binding and
`requestedEffort`/`acceptedEffort` are additive audit aliases. They are equal
when present because unsupported effort requests fail closed before dispatch;
when the model default is selected without an explicit request,
`requestedEffort` is omitted while `acceptedEffort` records the default binding.
`defaultEffort`, `effectiveEffort`, `effortEvidenceMethod`, and
`effortCapabilityHash` remain separate. `effectiveEffort` is omitted when the
provider does not report it.

Receipt statuses are `accepted`, `queued`, `started`, `completed`, `failed`,
`cancelled`, and `interrupted`. `queued` means native Pi accepted a busy-turn
follow-up but its own user-message delivery has not yet been observed. For
ordinary Pi LLM runs, `completed` is written
only after the normalized `agent_end` turn boundary; `agentSession.prompt()` may
return at auto-compaction while the same session resumes and is therefore not
terminal evidence. Synchronous Pi extension slash commands are the explicit
exception: their documented handler return is terminal and their receipt may
have no `agentEndAt`. Defensive task orchestrators consuming older servers
should not trust an ordinary Pi `completed` receipt whose `agentEndAt` is absent.
`interrupted` is written during startup
recovery when a process died or was restarted while a run was accepted or
started; its `errorCode` is `SERVER_RESTART` and it is not automatically
retried. Since contract `1.51.0` its `interruptionReason` is `drain_timeout`
when a drain-then-restart announced the cut-off and `server_restart`
otherwise, and the child's watch fires at boot (see
[Drain-then-restart](#drain-then-restart)). Receipts contain identity, timestamps, status, stable error codes, bounded run-scoped token usage when a runtime terminal result measures it, additive payload-free output evidence, and payload-free liveness evidence — never prompt text, transcript bodies, event payloads, credentials, cookies, or cumulative session/context totals. `outputEvidence.disposition` distinguishes normalized text, observed terminal no-text, and unknown output evidence; it does not assess semantic answer quality. For Command Code, missing or malformed terminal usage is omitted.

**Coalesced Pi follow-up receipts (contract 1.58.1).** Pi drains queued
follow-ups inside ONE agent loop: at its would-stop point the loop pulls the
follow-up queue and continues the same loop, closing the whole drain with a
single `agent_end`. Each queued follow-up therefore has its own receipt, and
the correlation is a stack: a follow-up is marked `started` when its own user
message appears in the transcript, and its receipt observes exactly the
assistant text between its own user message and the next follow-up's user
message (or the loop's end) — so `finalText` is that follow-up's own answer,
not the whole loop's last text. The loop's single `agent_end` completes every
delivered follow-up's receipt (each with `startedAt`, `agentEndAt` and its own
`finalText`). A follow-up whose queue entry was removed but whose user message
never arrived is not deliverable by that loop; after the session settles idle
such a receipt is terminalised `failed` with errorCode `NEVER_STARTED` (no
correlated delivery was observed). Inspect delivery/cessation evidence before
retrying; a failed receipt alone does not prove that queued work cannot execute. The same terminalisation fires from a periodic
settle sweep when the loaded agent itself is unloaded (its queue died with it).
One honest exception stays `queued` by design: the SDK's abort path keeps the
queue (the loop returns early without draining), so a follow-up queued behind
an aborted turn remains deliverable by the next loop and its receipt stays
`queued` until that delivery, a session delete (`cancelled`) or a server
restart (`interrupted`). Cancel or delete the session if the work is no longer
wanted.

Contract `1.14.0` records the `run-activity-v1` policy and timeouts on new receipts. Only run-correlated agent/message/tool/control event classes advance the inactivity clock; this includes Pi `extension_ui_request` interactions, while `stream_activity` and observer/polling/retention activity do not. Bounded activity snapshots are persisted at most once per second, except attribution-critical control requests, and the latest observation is persisted again at terminalisation. A `TURN_STALLED` receipt retains its stable error code and adds `liveness.watchdog.reason` (`idle`, `absolute`, or `no_activity`) plus the last eligible observation. `no_activity` (additive, 2026-09-15) means the idle window elapsed with **no eligible activity event and no output evidence ever observed**: the run was accepted (and possibly marked started) without observed run-correlated progress. This is an observation limit, not proof that execution or later queue delivery is impossible. For a watch wake, confirm item delivery/removal before calling it lost or advising a retry; `stall-notification.ts` owns the evidence-aware notice wording. Consumers that switch on `reason` must handle all three values. Up to four `agent_end` observations may be retained, including observations that arrive after terminalisation. Terminal reasons are an explicit low-cardinality allowlist (`api_error_grace` currently); arbitrary runtime reason strings are omitted. Observations never reopen the receipt or reacquire capacity, and synthetic `agent_end` does not itself make either direct or queued Pi work successful. `cessation` is deliberately separate: a terminal signal may be `unconfirmed`, watchdog/restart boundaries remain `unknown`, and a synchronous Pi slash-handler return is `confirmed` only for that documented handler boundary; consumers must not infer arbitrary worker or external-side-effect quiescence. Contract `1.45.0` adds a sibling failure mode: a Pi prompt whose turn never started at all (an extension input-hook swallow) fails fast as `PROMPT_NOT_EXECUTED` after a bounded grace instead of ever reaching the watchdog; a live foreign owner of the session lease refuses the dispatch up front as `409 SESSION_OWNED_BY_OTHER_RUNTIME` (no receipt created), and a dead owner is recovered automatically before dispatch.

For final-artifact certainty, read the matching receipt and then both transcript projections: `GET /sessions/:id/transcript?scope=visible_full` for the complete bounded runtime-agnostic output and `GET /sessions/:id/transcript?view=screen` for the UI-faithful projection. `scope=screen` is not a valid replacement for `view=screen`. Require terminal state, output evidence, and transcript/screen hashes or counts to remain unchanged across the caller's bounded quiescence readback window. `outputEvidence.disposition=text` only proves normalized assistant text was observed; `no-text` and `unknown` are non-conclusive and do not assess semantic answer quality. The default `session evidence.runChronology` carries only the compact disposition to stay within its response budget; use the full receipt or `expand=runs` for all output counts. Do not infer transport loss from an empty recent or screen projection without checking full transcript, history, diagnostics, and runtime-owned evidence.

During the owner-approved Phase 7 shadow gate, Pi prompts submitted through the disposable `validationMode` Internal API server add an optional `phase7Shadow` projection. Normal development/production servers do not enable this observation. It is evidence only: `mode:"shadow"` never changes routing or ownership. The projection contains the server policy `phase7-pi-shadow/v1`, a bounded `standard`, `heavy`, or `long-horizon` profile, low-cardinality reason codes, session affinity, and the honest `shared-service`/`pi-control-process` resource identity (`sessionScoped:false`). Prompt text is never persisted. The frozen thresholds are 4,096 UTF-8 prompt bytes, 8 attributable `tool_execution_start` events, and 60 seconds for a separate long-horizon signal; duration is not treated as resource-pressure proof. The existing uncontained Pi path remains the only execution path, and the field is absent for other runtimes and non-validation servers.

**Never-started runs (contract 1.57.0).** A dispatched run — receipt `started` — that never produced a single eligible activity event or any output evidence is terminalised by the start watchdog as `failed` with errorCode `NEVER_STARTED` once the start window elapses (`INTERNAL_API_RUN_START_WINDOW_MS`, default 120000 ms; `0` disables start detection and restores the legacy classification, where the same shape waited for the 15-minute idle window and was reported `TURN_STALLED`). The receipt records `liveness.watchdog.reason: "no_activity"` plus an additive `startWindowMs` naming the deciding window. The decision logs a server warning carrying the notice ("Run never started" names the watchdog outcome; it does not by itself prove non-execution or absence of capacity debt; no Telegram since 29 Dec 2026) and fires the run's watchers: completion-type watch conditions ingest a synthetic completion flagged `runNeverStarted: true` with `runId`, `acceptedAt`, `startWindowMs` and `errorCode` — the in-flight counterpart of `interruptedByRestart`, dataMatch-able the same way, so a parent's standing watch learns without polling. Queue-pending Pi follow_up receipts are exempt from the start watchdog: queue-pending is legitimate, and the queue's delivery truth governs the receipt from markStarted onward. (Contract `1.58.1` extends the same terminal state — no correlated delivery observed; check evidence before retrying — to a queued follow-up the runtime can no longer deliver once its session settles idle: consumed without a matching user message, cleared, or unloaded with its agent. See [Coalesced Pi follow-up receipts](#coalesced-pi-follow-up-receipts-contract-1581).)

**Devin queued delivery evidence (contract 1.71.0).** Busy follow-ups retain their own receipt/item identity and remain `queued` until an awaited start-record barrier at actual dequeue. Their execution start/idle clocks do not run while they are waiting; the absolute acceptance budget stays bounded. Queue removal/cancellation is item-scoped and must not abort an unrelated running turn or queued neighbour. `liveness.delivery` distinguishes recorded queue/dispatch/removal facts from unconfirmed delivery and late terminal evidence; absence of progress alone is not safe retry advice. The in-memory Devin queue does not survive restart. Only runtime-specific write-ahead evidence can establish non-dispatch; a generic Pi queued receipt at restart remains unconfirmed. A same-key retry replays the recorded receipt rather than enqueueing a second item. Check the receipt, queue/cessation evidence and transcript before retrying with a new key.

**Post-terminal response fence (contract 1.57.0).** If a run's receipt reaches a terminal state while its synchronous dispatch is still waiting — because an abort, delete, run-cancel or watchdog terminalised it externally and the runtime adapter never handed the dispatch chain back — the dispatch waits at most `INTERNAL_API_POST_TERMINAL_SETTLE_MS` (default 10000 ms) for the runtime, then fences the execution (observers detached) and writes the HTTP response from the receipt's outcome with errorCode `RUN_TRANSPORT_LOST` and the `runId`. A terminal receipt can no longer correspond to a silently hung request; the receipt remains the authoritative terminal outcome.

Idempotency is scoped to `(sessionId, idempotencyKey)` and defaults to 24 hours
from acceptance (`INTERNAL_API_RUN_IDEMPOTENCY_TTL_MS`). A same-key retry with
the same message/mode/verbosity/detach returns HTTP 200 with
`{ sessionId, runId, duplicate: true, receipt }` (plus `detached: true` when
applicable) and does not invoke the runtime again. A same-key request with a
different fingerprint returns `409 IDEMPOTENCY_KEY_CONFLICT`; after the TTL, the key may be reused
for a new run while the old receipt remains subject to bounded retention. If a
local busy, state-check, or receipt-persistence race rejects the reservation
*before* runtime dispatch, its receipt remains as cancelled/failed evidence but
the key is released so a later retry can perform the work.

**Final assistant text (contract 1.47.0).** A receipt carries `finalText` —
the last assistant text of the run (the text after its last tool call, else the
last non-empty assistant text), tail-truncated to 4096 characters — and
`finalTextTruncated: boolean`. Both are absent (not empty) when no assistant
text was observed for the run, e.g. a tool-only turn or a run that never
started. It is derived from the same normalized events the receipt already
observes, so it is available for every runtime whose events reach the run
(Pi, Claude, OpenCode, Antigravity, Command Code). User prompts echoed as text
deltas are ignored. The session evidence bundle strips it to stay
payload-free; read `GET /runs/:runId`. Feature-detect with
`features.runReceiptFinalText`.

```json
{ "runId": "…", "status": "completed", "finalText": "All 12 tests pass.", "finalTextTruncated": false }
```

**Child completion block (contract 1.58.0, C3a).** A child can end its task with one fenced
block whose info string names the schema, holding JSON with
`"schema": "pi-completion/v1"`:

```completion
{"schema":"pi-completion/v1","status":"done"}
```

The server parses the **last** complete block in the run's
full final assistant text (a scan window of the last 65,536 characters, so a long answer
cannot push the block out of reach; the block itself is capped at 16,384 characters) and
records on the receipt:

- `completion` — the parsed block when it validated: `status` (`done` / `blocked` /
  `partial`), `summary`, `commands[]` (`command`, `exitCode`, `note`), `tests[]` (`name`,
  `result: pass|fail|skip`, `note`), `commits[]` (`sha`, `repo` path, `subject`),
  `filesChanged[]`, `openIssues[]`, and `blockedReason` (required when `status` is
  `blocked`). The schema is strict: unknown fields are `SCHEMA_VIOLATION`s.
- `completionDelimiter` — which delimiter matched (correction 01): `completion` (the
  protocol fence) or `json-tagged` (the one tolerance: a `json`-tagged or untagged fence
  whose object carries exactly `"schema": "pi-completion/v1"`; any other `json` fence
  stays "no block", and a malformed tagged fence surfaces the typed error only when no
  complete `completion` block exists in the text). Present iff `completion` is, so
  parents can count how often the fallback fires.
- `completionError` — a typed error when a block was found but rejected:
  `MALFORMED_JSON`, `SCHEMA_VIOLATION` (with `fieldPath`, e.g. `commits.0.sha`),
  `OVERSIZED_BLOCK`, or `UNCLOSED_FENCE`.

A run whose output contains no block has **neither** field (additive absence; nothing
changes for existing callers). The parse never throws on model output. The parser is
strict, bounded and pure; delimiter rules: an opening fence is a line of 3+ backticks at
line start with the exact info string `completion` (or, since correction 01, `json` or
no info string when the object carries exactly `"schema": "pi-completion/v1"` — the
schema tag is the marker, recorded via `completionDelimiter`); the closing fence is the
next backticks-only line at least as long as the opening; a new protocol opening while a
block is open abandons the previous attempt (a model retry); the last complete block wins.
Feature-detect with `features.runCompletionBlock` (which also carries the schema name,
fence info, caps and field names so clients can build the dispatch template).

**Latest completion per session (contract 1.58.0, C3a).** Goal-driven children end in
goal-engine continuation turns that hold **no run receipt** (a C2-accepted boundary), so
receipt-only capture would miss most real completions. `GET /sessions/:id` (and `/info`)
therefore carries an additive `latestCompletion` field — the latest capture for the
session from either source, with `source` (`{"runId": "…"}` for a receipted run, or
`{"kind": "session_turn", "agentEndAt": "…"}` for a turn observed without a receipt —
browser, goal-engine or any extension), `capturedAt`, and exactly one of `completion` or
`completionError`. Absent when no block was ever observed (a turn with no block records
nothing). Observation runs at the Internal API's event-broker publish point, before
rate-limit coalescing, for every runtime that publishes events (Pi, Claude, OpenCode,
Antigravity, Command Code). Deliberate blind spots: a message-update stream that hits the
broker's per-session rate limit is coalesced and loses intermediate delta text (the
receipt path is unaffected — it observes pre-broker; under shedding a non-Pi runtime's
session-turn capture can miss a block that its receipt still caught), and captures live
in-process only (a restart clears the latest-per-session view; receipts stay durable).

```json
{
  "latestCompletion": {
    "source": { "kind": "session_turn", "agentEndAt": "2026-09-30T01:23:45.678Z" },
    "capturedAt": "2026-09-30T01:23:46.000Z",
    "completion": {
      "schema": "pi-completion/v1",
      "status": "done",
      "commands": [{ "command": "npm test", "exitCode": 0 }],
      "commits": [{ "sha": "abcdef1234567", "repo": "/root/repo" }]
    }
  }
}
```

Receipts are persisted under `INTERNAL_API_RUN_RECEIPTS_DIR` (default
`~/.pi-web-ui/run-receipts`). Retention targets terminal receipts older than 30
days and terminal receipts beyond the newest 1,000 (an unexpired 24-hour
idempotency window is never pruned early). Pruning runs during receipt writes
and server startup; old receipts may return `RUN_NOT_FOUND` after retention.

`executionInstanceId` is the Claude profile id when recorded (or
`claude-default` for older sessions without profile metadata). Profile-backed
Claude receipts also carry `modelSelector: "profile:<id>"`, while `model`
remains the effective runtime model. Pi, OpenCode, and Antigravity use
`pi-local-default`, `opencode-default`, and `antigravity-default` respectively.

Transport matters for lifecycle: `detach:true` is the disconnect-safe,
server-side fire-and-forget mode and is valid only with `verbosity=answers`.
The `tasks` and `full` prompt modes hold an SSE stream open for supervision; if
that streaming client disconnects, the server cancels the run and aborts the
runtime. Do not treat a streaming request as a durable background job.
SSE responses have a 4 MiB outgoing-buffer limit: a slow reader or an event
that cannot fit is disconnected explicitly, without a false completion marker.
For an attached `tasks`/`full` prompt this retains the same cancellation
semantics; use detached `answers` when the work must survive observer loss.

---

### Session identity in runtime environments (contract 1.47.0)

Every per-session runtime subprocess Pi Web UI spawns receives the session's
Pi Web UI identity, so the agent inside can address its own session (for
`X-Parent-Session`, an `onFire` target, or a transcript lookup):

| Variable | Value |
|---|---|
| `PI_WEB_UI_SESSION_ID` | canonical internal session id (the id used on `/api/v1/sessions/:id`) |
| `PI_WEB_UI_SESSION_ORIGIN` | registry `origin`: `browser`, `internal-api` or `native-discovered`; omitted when unknown (legacy entries) |
| `PI_WEB_UI_PARENT_SESSION_ID` | parent session id; present only when the session is linked to a parent |
| `PI_WEB_UI_AGENT_OS_CAPTURE` | the session's `agentOsCapture` (`enabled` / `disabled`); present only when it was set at creation |

Covered: Claude SDK and cli-direct (`claude -p`) processes, Antigravity's
persistent `agy` process, and Command Code processes. Values inherited from the
server's own environment are replaced or removed. Not covered: Pi sessions run
in-process and keep their existing `PI_SESSION_ID`; OpenCode runs one shared
`opencode serve` and the Claude channel backend one shared PTY, so neither has a
per-session environment. A persistent `agy` process keeps the identity it was
spawned with (parent linkage is set at creation, before the first prompt).
These names are a cross-repo contract read by Agent OS — never rename them.
Feature-detect with `features.sessionEnvIdentity` (and
`features.sessionAgentOsCapture` for the capture variable). Pi sessions have no
subprocess environment; Agent OS resolves their `agentOsCapture` from the
registry entry by session id.

---

### Capabilities

```
GET /api/v1/capabilities
```

Use this first if you are building tools or running live validation.
It reports runtime availability, Claude backend mode, and feature flags.
For Claude, `backendMode` is broad (`sdk`, `direct`, or `channel`); use model/profile metadata from `/models` or session info when you need the exact selected profile.

Contract 1.47.0 adds four feature objects (truthy when supported):
`sessionEnvIdentity` (`variables`, `runtimes`), `runReceiptFinalText`
(`field`, `truncatedField`, `maxChars: 4096`), `watchDeadlineCondition`
(`conditionType: "deadline"`, `field: "afterSeconds"`, `minSeconds: 1`,
`maxSeconds: 86400`) and `watchFireIfSettled` (`registerField:
"fireIfSettled"`, `eventTypes: ["agent_end","goal_end"]`), plus
`sessionAgentOsCapture` (`createField: "agentOsCapture"`, `values:
["enabled","disabled"]`, `env: "PI_WEB_UI_AGENT_OS_CAPTURE"`). Contract 1.58.0
adds `runCompletionBlock` (`schema`, `fenceInfo`, `receiptFields`,
`sessionSurfaceField`, `maxBlockChars`, `parseWindowChars`) — the child
completion block constants for dispatch templates and contract snapshots.

**Response (200):**
```json
{
  "status": "ok",
  "contract": {
    "name": "pi-web-ui-internal-api",
    "routePrefix": "/api/v1",
    "majorVersion": "v1",
    "contractVersion": "1.26.0",
    "stability": "beta",
    "contractDoc": "docs/INTERNAL-API-CONTRACT.md"
  },
  "features": {
    "retentionLeases": true,
    "durableRetention": true,
    "residentRetention": true,
    "executionAdmission": true,
    "runLivenessEvidence": true,
    "sessionRecoveryEvidence": true,
    "capacityEndpoint": "/api/v1/capacity",
    "piProviderPolicy": {
      "blockedProviders": []
    }
  },
  "runtimes": {
    "pi": {
      "available": true,
      "backendMode": "native",
      "supportsFollowUp": true,
      "followUpSemantics": "queue_while_busy",
      "supportsSteer": true,
      "supportsSteerWhileBusy": true,
      "supportsInteractiveQuestions": false,
      "supportsStructuredQuestionResponse": false,
      "supportsModelSwitch": true,
      "supportsThinkingLevel": true,
      "supportsPinning": true,
      "supportsReplayHistory": false,
      "supportsApprovals": false,
      "supportsHeartbeat": false
    },
    "claude": {
      "available": true,
      "backendMode": "sdk",
      "supportsFollowUp": true,
      "followUpSemantics": "new_turn",
      "supportsSteer": true,
      "supportsSteerWhileBusy": true,
      "supportsInteractiveQuestions": true,
      "supportsStructuredQuestionResponse": true,
      "supportsModelSwitch": true,
      "supportsThinkingLevel": true,
      "supportsPinning": true,
      "supportsReplayHistory": true,
      "supportsApprovals": true,
      "supportsHeartbeat": true
    },
    "opencode": {
      "available": true,
      "backendMode": "server",
      "supportsFollowUp": true,
      "followUpSemantics": "new_turn",
      "supportsSteer": false,
      "supportsSteerWhileBusy": false,
      "supportsInteractiveQuestions": false,
      "supportsStructuredQuestionResponse": false,
      "supportsModelSwitch": true,
      "supportsThinkingLevel": true,
      "supportsPinning": true,
      "supportsReplayHistory": true,
      "supportsApprovals": true,
      "supportsHeartbeat": false
    },
    "antigravity": {
      "available": true,
      "backendMode": "stream-json",
      "supportsFollowUp": true,
      "followUpSemantics": "queue_while_busy",
      "supportsSteer": false,
      "supportsSteerWhileBusy": false,
      "supportsInteractiveQuestions": false,
      "supportsStructuredQuestionResponse": false,
      "supportsModelSwitch": true,
      "supportsThinkingLevel": true,
      "supportsPinning": true,
      "supportsReplayHistory": true,
      "supportsApprovals": false,
      "supportsHeartbeat": false
    }
  }
}
```

### Execution capacity

```
GET /api/v1/capacity
```

Returns the current process-local Internal API turn budget, active counts by
runtime (including any newly advertised runtime), the slot reserved for
interactive Web UI work, separate control/execution capacity, measured
cgroup-v2 memory usage (or process RSS/host RAM fallback), optional PID/task and
host-pressure/event evidence, conservative-knob provenance, and
`retryAfterSeconds`. Additive fields such as `classes`, `control`,
`stalledRuns`, `quarantinedRuns`, `quarantinedOldestAgeMs`,
`oldestActiveRunStartedAt`, `disposalLane` and `disposalOwners` are
process-local diagnostics. Contract `1.49.0` adds the V8 heap gate (`heap`),
the sustained event-loop lag gate (`eventLoopLag`) and the drain state
(`draining`). Contract `1.59.0` adds `quarantinedOldestAgeMs` — the age in
milliseconds of the oldest quarantined admission lease (a terminal
`cancelled`/`failed` run whose runtime cessation was never confirmed, so its
slot is held as capacity debt; absent when nothing is quarantined). The L1
reconciliation guard releases a quarantined slot once the run's whole session
is confirmed quiescent, so a non-zero age that keeps growing across a settled
session is the incident signal, not steady state.

```json
{
  "available": true,
  "activeTurns": 0,
  "maxActiveTurns": 8,
  "interactiveReserve": 1,
  "apiTurnLimit": 7,
  "controlReserve": 1,
  "executionCapacity": 7,
  "controlAvailable": true,
  "emergencyMode": false,
  "memory": {
    "currentBytes": 268435456,
    "limitBytes": 8589934592,
    "headroomBytes": 8321499136,
    "minimumHeadroomBytes": 536870912,
    "reservedBytesPerTurn": 268435456,
    "projectedHeadroomBytes": 8053063680,
    "source": "service"
  },
  "runtimes": {
    "pi": { "activeTurns": 0, "maxActiveTurns": 7 },
    "claude": { "activeTurns": 0, "maxActiveTurns": 7 },
    "opencode": { "activeTurns": 0, "maxActiveTurns": 7 },
    "antigravity": { "activeTurns": 0, "maxActiveTurns": 7 },
    "commandcode": { "activeTurns": 0, "maxActiveTurns": 7 }
  },
  "pids": { "current": 12, "max": 512, "source": "service", "pressure": false },
  "host": { "memAvailableBytes": 4294967296, "source": "host", "telemetryAvailable": true, "hostPressure": false },
  "memoryEvents": { "oom": 0, "oomKill": 0, "high": 0, "source": "service" },
  "admissionConfig": { "explicitKnobs": ["maxActiveTurns"], "prodFallbackKnobs": [] },
  "control": { "inFlight": 0, "queued": 0 },
  "disposalLane": { "inFlight": 0, "queued": 0 },
  "heap": {
    "usedBytes": 209715200,
    "limitBytes": 4345298944,
    "projectedBytes": 276824064,
    "reservedBytesPerTurn": 67108864,
    "pressureFraction": 0.75,
    "recoveryFraction": 0.65,
    "pressureBytes": 3258974208,
    "recoveryBytes": 2824444313,
    "pressure": false,
    "source": "v8"
  },
  "eventLoopLag": {
    "thresholdMs": 300,
    "recoveryMs": 150,
    "sustainedReadings": 2,
    "consecutiveHighReadings": 0,
    "pressure": false,
    "telemetryAvailable": true,
    "stale": false,
    "lastP99Ms": 84,
    "lastReadingAt": "2026-09-29T12:00:00.000Z",
    "source": "a2"
  },
  "draining": null,
  "retryAfterSeconds": 2
}
```

`available`/top-level `reason` reflect resource pressure and global execution checks. Consumers must
also inspect their runtime counter; the final prompt-time check can still refuse
for `runtime_limit`. `controlAvailable` describes the reserved P0/P1 control
lane, while `executionCapacity` describes ordinary P2/P3 execution. Conductors
should preflight, but the prompt route remains the atomic authority because
capacity can change between reads. A refusal is HTTP `429` (or `503` for
resource-pressure reasons) with code `ADMISSION_CAPACITY_EXHAUSTED`, stable
`reason` (`global_limit`, `runtime_limit`, `memory_pressure`, `pid_pressure`,
`host_memory_pressure`, `heap_pressure`, `event_loop_lag`, `draining` or — since
1.62.0 — `quarantined_debt`), body
`retryAfterSeconds`, and a `Retry-After` header. Only `global_limit` and
`runtime_limit` are `429`; every other reason is `503`. Capacity limits active
turns, not durable sessions or retention leases; no hidden queue is created.

**Quarantined debt (contract 1.62.0, W2-f).** Admission leases whose runtime
never confirmed quiescence stay held ("quarantined") until the reconciliation
guard releases them, and they consume turn slots and memory reservation while
`GET /capacity` memory looks free. When such leases are what tips a refusal over
(it would clear without them) the body carries `reason: "quarantined_debt"`,
`admissionReason` (the underlying `global_limit`, `runtime_limit` or
`memory_pressure`), `quarantinedRuns` and `quarantinedOldestAgeMs`; the HTTP
status (`429`/`503`) and code are unchanged. `runtime_limit` is attributed only
to quarantined leases of the same runtime. A refusal that would persist without
the quarantined leases keeps its plain reason. `GET /capacity` still carries
`quarantinedRuns` / `quarantinedOldestAgeMs` for preflight.

**Claude profile concurrency (contract 1.61.0, W0-c).** Each Claude SDK profile
has its own `maxConcurrent` cap (default **8**; override per profile in the
profiles file). `GET /capacity` carries `claudeProfiles: [{ profileId,
maxConcurrent, active }]` and each `profile:<id>` entry of `GET /models` carries
`maxConcurrent`, so a conductor can see the cap before fan-out. A `prompt` /
`follow_up` that would start a new turn on a session whose profile is at its cap
is refused up front — HTTP `429`, code `PROFILE_CAPACITY_EXHAUSTED`, body
`profileId`, `maxConcurrent`, `active`, `retryAfterSeconds`, and a `Retry-After`
header — **before a run receipt is created**; it is never accepted and then
failed as `RUNTIME_ERROR`. Batch prompt entries report the same code per item and
a watch wake treats it as transient. `steer` joins an already-live turn and is
exempt. The in-service throw remains as the last-line guard against a race
between this check and the turn starting.

**Heap and lag gates (contract 1.49.0, B2).** Both refuse P2/P3 only; P0/P1
control is never refused by them.

- `heap_pressure`: the projected V8 heap is `heap.usedBytes` (V8
  `used_heap_size`) plus `heap.reservedBytesPerTurn` for each active P2/P3 turn
  and one for the candidate. Refusal starts when the projection reaches
  `heap.pressureBytes` (`pressureFraction` × `heap_size_limit`, default 0.75)
  and holds until it falls strictly below `heap.recoveryBytes` (default 0.65).
  With the 4 GiB production cap that is ≈3 GiB to trip and ≈2.6 GiB to recover,
  an order of magnitude above the ≈200 MB post-GC floor measured in the B1
  confirmation soak, so ordinary operation never trips it and ≈1 GiB stays
  free for in-flight turns and a full collection before the OOM.
- `event_loop_lag`: each A2 health reading (every 30 s, lag p99 over a 60 s
  window) feeds admission. `sustainedReadings` (default 2) consecutive readings
  with p99 ≥ `thresholdMs` (default 300 ms) latch the refusal; only a reading
  with p99 strictly below `recoveryMs` (default half the trigger, 150 ms)
  releases it. A reading with no samples is ignored; a latched state whose last
  reading is older than 180 s fails open and reports `stale: true`; a stale gap
  resets the streak and the latch, so latching again needs fresh consecutive
  readings. Invalid lag knobs warn and fall back to the derived defaults.
  `telemetryAvailable: false` means no reading has arrived yet (the gate is
  inert, not green).
- Refusals for both carry `Retry-After: 30` (one A2 interval; the state cannot
  change sooner). `draining` uses the ordinary `retryAfterSeconds`.

**Creates are admission-checked (1.49.0).** `POST /sessions`, each
`POST /sessions/batch` entry and `POST /sessions/:id/transfer` with `createNew`
are refused with the same `503` shape under any pressure reason or while
draining, before any runtime work. Batch entries report
`error: { code: "ADMISSION_CAPACITY_EXHAUSTED", reason, message, retryAfterSeconds }`.
Turn-slot saturation never refuses a create: a create holds no turn, and the
later prompt is what needs a slot.

**Disposal is always available (1.49.0).** `DELETE /sessions/:id` is exempt
from the critical memory floor (`controlAvailable: false`, where other control
answers `503 CONTROL_CRITICAL`) and runs in its own bounded lane
(`disposalLane`, 4 concurrent, 32 queued), so neither the floor nor a
saturated control lane can refuse the operation that frees memory.
`POST /sessions/:id/abort` is also exempt from the floor (it stays on the
control lane). Heap pressure, lag and draining never refuse either. The
Internal API has no batch-delete route; delete sessions one by one.

A busy direct `steer` retains its own request receipt but joins the existing
execution: it does not reserve another P2 turn. Delivery uses the bounded
control lane, while receipt completion waits for the joined turn. The emergency
memory floor still applies. Cancelling a joined observer (including its stream
or watchdog timeout) must not abort the underlying execution; explicit session
abort remains the operation that stops it. Busy watch steering remains in-place
delivery without a new run receipt.

PID pressure is a conservative projection, not a count of child agents:
`pids.current + (classes.P2.active + classes.P3.active + 1) * pids.reservedPidsPerTurn`
is refused at or above `pids.max`. Refusal messages include `currentTasks`,
`reservedTasks`, `projectedTasks` and `taskLimit` from the deciding sample.
Reservations protect admitted work whose subprocess growth is not yet visible.
A nominal execution ceiling is therefore not a promise that every slot fits.
`activeTurns` counts admission permits, not request receipts or all host work;
browser/native-CLI work and autonomous goal continuations are not comprehensively
metered by this counter.

The receipt lifecycle owns permit release. Failed/cancelled work with uncertain
cessation retains its permit until the runtime adapter confirms quiescence;
the bounded drain deadline quarantines unresolved debt rather than advertising
false capacity. Rejection before dispatch releases immediately once its receipt
transition is durable. If receipt storage remains unwritable, existing permits
stay held rather than bypassing the durability/drain fence; restore storage
access and inspect the receipt before recovery. Adapter-idle evidence is not
proof that every tool descendant has stopped.

---

### Drain-then-restart

Contract `1.52.0` (B4, extended by B4.1). A restart of `pi-web-ui.service` kills
every in-process child (KillMode=control-group). A drain lets in-flight work
finish first, keeps new work out, and makes sure parents learn about anything
the restart still cuts off. Operators do not call this by hand:
`npm run production:drain-restart` (see
[`DEPLOYMENT.md`](../DEPLOYMENT.md#deploy--redeploy-flow)) drives it.

```
POST   /api/v1/drain   {"reason": "deploy 1.51.0", "timeoutSeconds": 600, "holdSeconds": 300}
GET    /api/v1/drain
DELETE /api/v1/drain
```

- `POST` closes admission for new P2/P3 execution and **blocks** until a verdict:
  `settled` (no active execution turns — quarantined capacity debt excluded —,
  **no** nonterminal run receipts: `accepted`/`queued`/`started`, **and no**
  resident busy sessions) or `timed_out` (the `timeoutSeconds` bound, `0..3600`,
  default `600`, elapsed).
  `cutOffRunIds` lists the runs still in flight at a timeout and
  `cutOffSessionIds` the resident busy sessions: the restart will cut those
  off. `remaining.sessions[]` entries carry `runIds[]` — the session's
  nonterminal receipts at the measurement — so boot can tell a genuinely
  cut-off extension turn from one whose receipt-backed run finished inside the
  hold window (a session whose recorded receipts ALL terminalised before the
  kill is NOT announced as interrupted at boot). A second `POST` while a drain
  runs joins it (`joined: true`) and its own parameters are ignored. The body
  is validated strictly (`reason` 1–500 characters, integer seconds, no
  unknown fields).
- **Self-drain guard (correction 01).** `POST` accepts an optional
  `excludeSessionIds` (safe `[a-zA-Z0-9_-]` ids, at most 8): sessions excluded
  from the BUSY-SESSION wait only — their receipts and admission turns still
  count and reconcile normally — and listed in `excludedSessionIds`. A session
  that runs the deploy from its own turn would otherwise wait the full timeout
  for, then be killed with, the caller. `scripts/restart-production.sh`
  forwards `PI_WEB_UI_SESSION_ID` (else `PI_SESSION_ID`) automatically when
  set, logs that it did, and never forwards an unsafe value; a joining `POST`
  ignores the joiner's exclusions.
- **B4.1 — the drain sees every busy session.** Before 1.52.0 the settle wait
  counted only what the Internal API meters, so a Pi turn started by the goal
  engine, another extension (watch-wake deadline, subagent) or the browser
  (P0) held nothing the drain could see and a deploy could kill it silently.
  The wait now also counts every resident busy session: Pi sessions via the
  manager's status flag and the SDK's public `AgentSession.isStreaming` state,
  other runtimes via their existing busy flags over a cross-runtime snapshot
  refreshed on EVERY drain measurement (shared in-flight refresh: overlapping
  callers await one refresh; Pi is always read live). Busy sessions block the
  drain exactly like runs (a browser turn is the same class of in-flight work
  as an orchestration child; killing it silently is the harm this lane exists
  to close) and the configured timeout bounds the wait either way, so a
  chatty interactive turn cannot stall a deploy indefinitely.
  `remaining.sessions` lists them payload-free (`sessionId`, `runtime`,
  `busyReason` — e.g. `sdk_streaming`, `status`, `status+sdk_streaming`,
  `runtime-running` — plus `runIds`) so an operator can see WHY a drain is
  still waiting; a session idle at the drain is never counted.
- **Browser prompt fence (correction 01).** While a drain is active OR held
  (admission stays closed after the verdict until the restart or hold expiry),
  a WebSocket `prompt` — including slash commands, which also start turns — is
  refused with a user-visible `error` (`code: "SERVER_DRAINING"`,
  `retryAfterSeconds`, message names the restart) instead of starting a turn
  the restart would kill silently. Steer and follow_up keep their existing
  behaviour. With the Internal API disabled nothing is fenced.
- After the verdict admission **stays closed** until the process restarts. If
  no restart follows within `holdSeconds` (default `300`), the drain ends by
  itself, admission reopens, and `GET` reports `lastOutcome.endedBy:
  "hold_expired"`. `DELETE` ends it at once (`endedBy: "operator"`).
- While draining, `POST /sessions`, `/sessions/batch`, `/sessions/batch/prompt`,
  `/sessions/:id/prompt` and `/sessions/:id/transfer` answer
  `503 SERVER_DRAINING` with `Retry-After: 30`, `reason: "draining"` and a
  `drain` object, before any receipt exists. Pi goal control and Command Code
  prompts reach admission and get the same code; their pre-dispatch receipt
  ends `cancelled` with `errorCode: "SERVER_DRAINING"`. Watch wakes refused by a
  drain record the transient `ADMISSION_CAPACITY_EXHAUSTED` wake failure and are
  retried within their bounded retry; the watch firing itself stays in the
  ledger. Reads, control, abort, watches, approvals, adoption and `DELETE`
  keep working.
- The verdict is written to `internal-api-drain.json` beside the run-receipt
  directory (version `2`, with `cutOffSessions` beside `cutOffRunIds`; the
  reader still accepts a v1 record). The next process reads it once at boot
  (then renames it `internal-api-drain.json.consumed`).

**After the restart.** Every run the restart cut off ends `interrupted` with
`errorCode: "SERVER_RESTART"` (as before 1.51.0) and `interruptionReason:
"drain_timeout"` when the drain announced it, or `"server_restart"` when the
restart was unplanned. The parent learns without polling: for each watched
child with such runs, the server ingests one synthetic `agent_end` (plus
`goal_end` when that condition is still pending) through the normal watch path,
with `data.interruptedByRestart: true`, `runId`, `runIds`, `errorCode` and
`interruptionReason`. Once-semantics, `dataMatch`, `onFire` wakes and ledger
persistence all apply; the firing evidence reads `event agent_end (interrupted
by restart: run <id>, drain_timeout)`. An `onFire` wake for it always ends
with the line `(interrupted by restart: run <id>, <reason>)` — independent of
the message template and of `includeEvidence` — and one interruption wakes a
parent at most once per watched session (a second, coalesced attempt is
recorded `suppressed`, reason `coalesced_restart_reconciliation`). Register
`{"type": "event_type", "eventType": "agent_end", "dataMatch": {"interruptedByRestart": true}}`
to watch for interruptions only. A child session whose watch was not active at
the restart gets no firing; its receipt (`GET /api/v1/runs/:runId`) still shows
the interruption.

**Receipt-less busy sessions (B4.1).** An extension-driven or browser turn has
no run receipt, so boot reconciliation works from the drain record's
`cutOffSessions` instead: every watched child listed there that has no
recovered receipt gets the same synthetic `agent_end` (plus `goal_end` when
pending), with `data.runId: "busy-<sessionId>"` — a SYNTHETIC interruption
reference, not a receipt id — and `data.busySession: true` beside the usual
`interruptedByRestart`, `status: "interrupted"`, `errorCode` and
`interruptionReason` (`runIds` is absent). The wake suffix keeps the B4 form:
`(interrupted by restart: run busy-<sessionId>, drain_timeout)`. A child that
also has receipt-backed interrupted runs is reconciled from those receipts
only — one firing per session. A session whose recorded `runIds` ALL reached a
terminal state before the kill (the receipt-backed run finished inside the
hold window) is NOT announced as interrupted; an unknown outcome still
synthesises. A session cut off by an UNPLANNED restart (no
drain ran, so no record exists) still cannot be announced at boot; that blind
spot predates B4 and is unchanged.

---

### Session Evidence (compact troubleshooting bundle)

Use this as the first read when an agent starts from a session id. It resolves
all supported identifier forms in one call and returns a bounded metadata,
locator, diagnostics, and receipt bundle without requiring several follow-up
requests.

```
GET /api/v1/sessions/:id/evidence
GET /api/v1/sessions/:id/evidence?expand=diagnostics,transcript,screen,runs&limit=20
```

Accepted `:id` forms are the internal id, registry path, Claude native id,
OpenCode native id, and Antigravity conversation id. The response always uses
the canonical internal id.

The default response includes:

- aliases, runtime/status/backend/model/CWD/activity metadata, and execution identity;
- exact registry/runtime source locators and bounded journal commands;
- one compact, secret-scrubbed process-local diagnostics slice;
- a durable run-receipt summary plus a bounded three-run chronology;
- separate active durable/resident lease counts and current adapter materialization;
- warnings and links to `/info`, diagnostics, transcript, screen view, and history.

`expand` is opt-in and bounded. `diagnostics` increases the log slice,
`transcript` adds the visible-recent transcript, `screen` adds the UI-faithful
projection, and `runs` adds recent receipts. Prompts, raw JSONL, tool payloads,
and the global operational snapshot are not part of the default response.
Diagnostics reset on process restart; use the receipt summary and runtime-owned
source locators for durable evidence.

**Response (200, abbreviated):**
```json
{
  "sessionId": "a1b2c3d4-...",
  "runtime": "pi",
  "aliases": { "internalId": "a1b2c3d4-...", "path": "/root/.pi/agent/sessions/..." },
  "status": "idle",
  "backendMode": "native",
  "executionInstanceId": "pi-local-default",
  "diagnostics": { "processLocal": true, "expanded": false, "records": [] },
  "receiptSummary": { "durable": true, "count": 1 },
  "retention": { "durableLeaseCount": 0, "residentLeaseCount": 1, "latestExpiryAt": "2026-07-16T12:00:00.000Z" },
  "residency": { "state": "materialized", "observedAt": "2026-07-15T12:00:04.000Z" },
  "runChronology": [{ "runId": "7d7b...", "status": "completed", "liveness": { "activityPolicyVersion": "run-activity-v1" } }],
  "warnings": ["Diagnostics are process-local and reset when the server restarts."]
}
```

#### Response contract and bounds

The default response has these stable groups:

| Group | Contents | Default behaviour |
|---|---|---|
| `aliases` | canonical internal id, registry path, and available native ids | always present; the response `sessionId` is the canonical internal id |
| session metadata | `runtime`, `status`, `backendMode`, `model`, `cwd`, timestamps, message count, activity, and `executionInstanceId` | registry/service metadata only; no message body |
| `sources` | registry path, runtime-specific locators, and bounded journal/API commands | exact locators; commands are hints, not executed by the endpoint |
| `diagnostics` | compact structured records (`ts`, level, component, message, correlation ids, scrubbed error summary) | process-local; up to 10 records by default, dynamically trimmed to protect the default bundle budget, and `expanded: false` |
| `receiptSummary` | count plus the newest public run receipt when one exists | durable; receipts contain lifecycle identity/timestamps and payload-free liveness, never prompt bodies |
| `retention` | active durable/resident lease counts and latest expiry | excludes lease owner ids and labels; retention is not execution |
| `residency` | current adapter materialization (`materialized`, `not_materialized`, or `unknown`) | process observation; not progress or quiescence |
| `runChronology` | newest three compact run entries (identity/status/timestamps/error/liveness) | bounded durable chronology; independent of full `expand=runs` receipts |
| `warnings` / `links` | process-local/durable caveats and links to deeper reads | always present |

The default diagnostic message is truncated to 180 characters. `limit=N` is
clamped to 1–50; `expand=diagnostics` permits up to 50 bounded records with
messages truncated to 320 characters. Without expansions, oldest diagnostic
records are removed as needed to keep the serialized default fixture bundle
below 4.9 KB. Exact host paths are retained as locators, so unusually long custom paths
can contribute to the serialized size. Unknown expansion names are ignored.

Optional fields are included only when explicitly requested:

- `expand=transcript` adds the runtime-agnostic `visible_recent` transcript.
- `expand=screen` adds the structured UI-faithful screen projection and markdown
  rendering. Add `tools` and/or `thinking` to the same query when those screen
  details are needed (for example, `expand=screen,tools,thinking`).
- `expand=runs` adds up to `limit` public run receipts.
- Multiple values may be comma-separated; expansion never mutates the session.

Runtime locator keys are intentionally runtime-specific: Pi exposes its session
path/directory and worker hint; Claude exposes its Pi-owned replay path and, when
available, the native Claude JSONL path; OpenCode exposes its native session
source/API hint and Goal Engine state directory; Antigravity exposes its Pi-owned
JSONL path plus conversation DB and `agy` log locators.

The route is bearer-authenticated by the existing Internal API middleware and is
read-only. A missing identifier returns `404 SESSION_NOT_FOUND`; unsupported
methods return `405 METHOD_NOT_ALLOWED`. The endpoint does not execute the
returned commands, read raw JSONL by default, emit notifications, create or
delete sessions, prompt a runtime, change pins/watches, or expose the global
operational snapshot.

The read is strictly non-mutating: it does not prompt, create, upsert, pin,
watch, emit notifications, or change session state.

---

### Diagnostics (self-service logs)

Contract 1.36.0 adds `summary.retention` (global process-window identity, retained
bytes/records, limits and loss counters) and optional `responseTruncation`
(`omittedLogs`, `omittedErrors`, `limitBytes`) when arrays exceed the 1 MiB response
budget. Filtered summary counts remain independent of array omission. Registry
or visibility source failure returns 503 `DIAGNOSTIC_SOURCE_UNAVAILABLE` with
`sources` status, without fabricated session counts or raw filesystem errors.
See [bounded diagnostics semantics](./OBSERVABILITY.md#diagnostics) and the
[contract record](./INTERNAL-API-CONTRACT.md) for limits and migration notes.

In-process observability over the same Unix socket agents already use — no need
to shell out to `journalctl` (often unavailable in an agent sandbox). A bounded
ring buffer captures recent structured log lines (secret-scrubbed on push), and
these endpoints return them. Authed like every other route (only `/health` is
exempt). See [`docs/OBSERVABILITY.md`](./OBSERVABILITY.md).

```
GET /api/v1/diagnostics                       # global recent logs + errors + summary
GET /api/v1/diagnostics?limit=200&minLevel=warn
GET /api/v1/sessions/:sessionId/diagnostics   # scoped to one session
```

**Query parameters:**

| Param | Values | Default | Notes |
|---|---|---|---|
| `limit` | 1–1000 | 200 | Max records returned |
| `minLevel` | `error`,`warn`,`info`,`debug` | (all) | Include this severity and above |
| `sessionId` | string | — | Exact correlation session id for global diagnostics; the session route supplies it automatically |
| `requestId` | string | — | Originating Internal API request id |
| `runId` | string | — | Durable prompt-dispatch id |
| `runtime` | string | — | Runtime label, e.g. `pi` or `claude` |
| `component` | string | — | Logger namespace, e.g. `ClaudeSdkService` |
| `since` | ISO timestamp | — | Exclude records older than this time |

**Response (200):**
```json
{
  "recentLogs": [
    { "ts": "2026-06-23T12:00:00.000Z", "level": "info", "component": "InternalAPI",
      "msg": "Prompt dispatched: runtime=pi …", "requestId": "req_…", "sessionId": "…", "runtime": "pi" }
  ],
  "recentErrors": [ { "ts": "...", "level": "error", "component": "...", "msg": "...", "error": { "name": "Error", "message": "...", "stack": "..." } } ],
  "summary": { "bufferedRecords": 35, "errorCount": 0, "warnCount": 1, "oldestTs": "...", "newestTs": "..." },
  "operational": {
    "turns": { "accepted": 12, "completed": 10, "failed": 1 },
    "sessions": { "total": 4, "byRuntime": { "pi": 2, "claude": 1, "opencode": 1, "antigravity": 0, "commandcode": 0 }, "byStatus": { "running": 0, "idle": 4, "error": 0 } }
  }
}
```

The session-scoped diagnostics route returns `404 SESSION_NOT_FOUND` for a
Command Code id. Global operational counts include all Command Code records.

Each record is a scrubbed structured log line. Secret values (tokens, passwords,
`Bearer …`, `sk-…` keys, sensitive keys like `apiKey`/`authorization`) are
redacted to `[REDACTED]` before they reach the buffer, so diagnostics never leak
credentials. `requestId`/`runId`/`sessionId` are preserved so an agent can
correlate a diagnostics slice with a prompt's lifecycle. The ring and
`operational` snapshot are bounded and process-local; they reset on restart and
are not a replacement for a durable receipt or transcript.
**Errors:**
- `401` — Missing/invalid token (authed like siblings)

---

### Event-type registry

A machine-readable catalogue of the normalized event kinds emitted on the
`/events` SSE stream, so consumers no longer have to infer event shapes from
docs + source. Derived from the contracted `SSE_EVENT_TYPES` so it cannot drift
from the stream. See [`docs/EVENT-PIPELINE.md`](./EVENT-PIPELINE.md).

```
GET /api/v1/events/types
```

**Response (200):**
```json
{
  "eventTypes": [
    { "type": "agent_start", "description": "A prompt turn started.", "category": "agent", "verbosity": ["full", "tasks"] },
    { "type": "message_update", "description": "Incremental assistant content (text delta).", "category": "message", "verbosity": ["full", "tasks"] },
    { "type": "tool_execution_end", "description": "A tool call finished (result included in full).", "category": "tool", "verbosity": ["full"] }
  ]
}
```

`category` is `agent | message | tool | control`. `verbosity` lists which stream
levels include the event (`full` = every event; `tasks` = the status-headline
subset). Authed like siblings.

---

### Notifications

One-way operator notifications on `agent_end`, plus explicit emits for local
consumers such as Agent OS or scripts. See [`NOTIFICATIONS.md`](./NOTIFICATIONS.md)
for the subsystem design, delivery semantics, env vars, and browser route.

```
POST   /api/v1/sessions/:sessionId/notifications/opt-in
DELETE /api/v1/sessions/:sessionId/notifications/opt-in
GET    /api/v1/sessions/:sessionId/notifications
POST   /api/v1/notifications
GET    /api/v1/notifications
GET    /api/v1/notifications/:notificationId
```

Use them like this:
- opt a session in when you want a Telegram ping on the next `agent_end`
- read session notification state/deliveries for ops/debug
- emit an explicit notification deterministically from another local tool
- inspect recent deliveries and failures without touching host logs

**Examples**

```json
POST /api/v1/sessions/:id/notifications/opt-in
{ "label": "Overnight refactor" }
```

```http
POST /api/v1/notifications
Idempotency-Key: 6d395ccb-7927-4cf3-83f5-8f333c849592
Content-Type: application/json

{ "title": "Agent OS", "body": "Review requested", "deepLink": "https://pi.example.com/?session=abc" }
```

A durable acceptance returns `202 Accepted`, `Location: /api/v1/notifications/<id>`,
and `{ notification, duplicate, statusUrl }`. Repeating the same key and payload
returns the original notification; reusing the key for another payload returns
`409 IDEMPOTENCY_KEY_CONFLICT`. The key is optional, but callers that retry after
an ambiguous response should always provide and reuse one.

**Tappable actions (contract 1.66.0, `CHANNEL.md` §7).** An explicit notification
may carry up to three buttons by sending three fields TOGETHER (all three or
none; anything else is a 400 `INVALID_REQUEST`):

```json
{
  "title": "Agent request",
  "body": "pi-01… wants to message claude-… about "deploy "",
  "actions": [ { "id": "approve", "label": "Approve" }, { "id": "reject", "label": "Reject" } ],
  "actionHandler": "agent-os-channel",
  "actionRef": "req-2026-10-19-01"
}
```

- `actions`: 1–3 of `{id, label}` — `id` matches `[A-Za-z0-9_-]{1,32}` (unique),
  `label` is 1–32 characters.
- `actionHandler`: a name the SERVER has registered — never a command. The
  registered names are advertised in `GET /capabilities` →
  `features.notificationActions.handlers` (built-ins: `agent-os-channel`,
  `agent-os-inbox`); deployments can override the whole map with the
  `NOTIFICATION_ACTION_HANDLERS` env JSON.
- `actionRef`: `[A-Za-z0-9_-]{1,64}`; the handler receives it as `{ref}` and the
  tapped action id as `{action}` (whole argv elements, `execFile`, no shell,
  20 s timeout).

On Telegram the actions render as a one-row inline keyboard. The owner taps;
the first tap wins: the handler runs once, every callback is answered, the
message is edited to the original text, a blank line, the result line — and no
buttons. Taps are accepted only when BOTH the Telegram chat id and the sender
id equal the configured owner chat id; anyone else is answered "Not allowed"
and nothing runs. `GET /api/v1/notifications/:notificationId` then reports
additive `actionTaken: {action, at, result}`; later taps are answered "Already
decided" and change nothing.

`GET /api/v1/notifications/:notificationId` returns its current delivery record.
`GET /api/v1/notifications` returns recent deliveries with `status`, `attempts`,
and `lastError`; `GET /api/v1/sessions/:id/notifications` scopes that to one
session and includes the current `optIn` record. Acceptance is durable, not proof
of Telegram delivery; external delivery is at least once.

---

### Session Control
```
POST /api/v1/sessions/:sessionId/control
```

Examples:

```json
{ "action": "set_model", "modelId": "opus" }
{ "action": "set_thinking_level", "level": "high" }
{ "action": "set_thinking_level", "level": "max" }
{ "action": "pin" }
{ "action": "pin", "pinTtlSeconds": 7200 }
{ "action": "unpin" }
{ "action": "acquire_retention", "retention": { "mode": "durable", "ttlSeconds": 7200, "ownerId": "conductor-b" } }
{ "action": "renew_retention", "retentionLeaseId": "<uuid>", "ownerId": "attempt-123", "pinTtlSeconds": 7200 }
{ "action": "release_retention", "retentionLeaseId": "<uuid>", "ownerId": "attempt-123" }
```

`acquire_retention` adds another independent lease to an existing session;
`renew_retention` and `release_retention` target exactly one source-owned lease.
`ownerId` is an optional cooperative same-host ownership check, not an RBAC
boundary. Releasing an API lease never clears a human Web UI or watch claim.

Legacy `pin` grants a **time-bounded** API residency claim (default 24h,
hard max 7d), returns `pinnedUntil`, and extends its deadline when repeated.
`unpin` releases the single legacy compatibility lease for that session but does not
touch other sources. The five-session-per-runtime limit belongs only to human Web UI claims.
See [source-owned session retention](#source-owned-session-retention-persistent-time-bounded).

`set_thinking_level` accepts `off | minimal | low | medium | high | xhigh | max`.
For Claude, `max` is forwarded to the SDK/direct CLI/channel effort control;
for Pi it is clamped by the selected model's SDK capabilities; and for
OpenCode it maps to that model's reasoning control. Clients should use the selected model's `thinkingLevels` from `/models` before requesting it. For Pi,
`level` in the successful control response is the effective read-back level
(after any SDK clamping), not merely an echo of the request.

For Command Code, use `{ "action": "set_effort", "effort": "low" }` (or
`medium`/`xhigh` for Qwen). Muse rejects every native effort value. This action
is idle-only, applies to the next turn, and returns the canonical binding,
requested/accepted aliases, default, and capability hash; when `effort` is
omitted it selects the discovered default and leaves `requestedEffort` absent.
It never changes `thinkingLevel`.

For the OpenCode runtime the level is translated, capability-aware, into the model's
reasoning controls in `opencode.json` (GLM → `thinking` + `reasoning_effort`;
other reasoning-capable gateway models → `reasoning_effort`; non-reasoning models
→ no-op) and the idle backend is recycled so the next prompt picks it up. See
[`OPENCODE-DIRECT-INTEGRATION.md`](./OPENCODE-DIRECT-INTEGRATION.md#reasoning-effort--thinking-control-capability-aware).

---

### Session History

```
GET /api/v1/sessions/:sessionId/history
```

Returns normalized replay events. All five runtimes are supported; Command Code sessions replay from the private normalized journal:
- **Claude** and **OpenCode** return native normalized replay events.
- **Antigravity** returns replay events reduced from Pi-owned turn logs.
- **Pi** returns a synthesized event list derived from the Pi session
  JSONL file (each user/assistant/tool line becomes a `message_end` or
  `tool_execution_end` event). This is a best-effort path because the
  Pi Coding Agent does not persist normalized events natively.

Use `GET /api/v1/capabilities` first to discover per-runtime replay
support (`supportsReplayHistory`).

For a runtime-agnostic, easier-to-consume view, prefer
`GET /api/v1/sessions/:sessionId/transcript`.

---

### Approval Responses

```
POST /api/v1/sessions/:sessionId/approvals/:requestId/respond
```

**Request (permission response):**
```json
{ "approved": true }
```

This is currently useful for Claude channel-backed permission requests and
OpenCode permission flows.

### Claude SDK `AskUserQuestion` responses

The same `/approvals/:requestId/respond` endpoint resolves a pending Claude SDK
`AskUserQuestion` request when the session's backend is the SDK backend. The
body carries structured answers rather than a simple approval:

**Request:**
```json
{
  "approved": true,
  "answers": {
    "Which region?": "eu-west-1",
    "What size?": "small"
  },
  "annotations": {
    "Which region?": { "preview": "eu-west-1", "notes": "closest to users" }
  }
}
```

| Field | Type | Required | Description |
|---|---|---|---|
| `approved` | boolean | **Yes** | Always `true` for a real answer; `false` is equivalent to `cancelled: true` |
| `answers` | object (string→string) | when not cancelled | Map from exact question text to the selected/checked answer(s). For multi-select questions, answers are comma-separated. |
| `annotations` | object | no | Optional per-question annotations (`preview`, `notes`). |
| `cancelled` | boolean | no | Set `true` to dismiss the dialog without answering. |

The SDK backend resolves the pending `canUseTool` callback with the answers and
Claude's turn continues. The path identifier may be either the question
`requestId` or its `toolCallId`; both identify the same pending SDK callback.
A successful SDK response includes `resolved: true`, `requestId`, `toolCallId`,
and `sessionId`. An unknown identifier returns HTTP 404 with
`APPROVAL_REQUEST_NOT_FOUND`; no response returns 2xx unless a live request was
actually resolved. If the request was known but is no longer pending (for
example it timed out or disconnected), the endpoint returns:

```json
{ "error": "That question already closed, so the answer was not delivered to the assistant.", "code": "ASK_ALREADY_CLOSED" }
```

with HTTP `409`. This replaces the earlier silent-drop behavior.

---

## Orchestration Endpoints

The endpoints below turn the Internal API into a first-class surface for
**multi-agent orchestration** — e.g. a parent agent that spawns parallel
child sessions on different runtimes, monitors them, collects results,
and transfers context between them. They are additive and do not change
any existing endpoint.

### Which endpoint should an orchestrator use?

| Need | Preferred endpoint | Notes |
|---|---|---|
| Discover runtime support before planning | `GET /capabilities`, `GET /models` | Ask what exists before choosing runtimes/models |
| Find the latest sessions (incl. after restart) | `GET /sessions?limit=&runtime=&since=` | Newest-first registry listing incl. ended sessions; use `archived`/`source` fields to filter. See [List Sessions](#list-sessions) |
| Find direct-CLI sessions of other runtimes | `GET /sessions/native` | Bounded read-only scan of claude/commandcode/opencode/antigravity on-disk stores. See [Native discovery](#native-direct-cli-session-discovery) |
| Create one child | `POST /sessions` | Use for explicit one-off session creation |
| Create many children | `POST /sessions/batch` | Parallel provisioning helper |
| Dispatch a prompt and only care about the final answer | `POST /sessions/:id/prompt` with `verbosity=answers` | Simplest request/response path |
| Watch progress live | `GET /sessions/:id/events` | **Unbounded SSE stream — ends only on client disconnect.** Streaming clients (browser `EventSource`) only; never a plain HTTP GET that waits for the body |
| Read recent activity in one bounded request | `GET /sessions/:id/events?mode=snapshot` | Request/response JSON of the broker's replay buffer; always terminates — the safe choice for scripts and agent tool calls |
| Wait for a child to finish safely | `GET /sessions/:id/wait` | Recommended fallback for Claude fan-out cases |
| Read child output in a runtime-agnostic form | `GET /sessions/:id/transcript` | Best default for orchestrators |
| Read what the user sees by default | `GET /sessions/:id/transcript?view=screen` | Fastest read-only UI-faithful view |
| Reconstruct UI-style event replay | `GET /sessions/:id/history` | Lower-level replay/event shape |
| Hand child context into another session | `POST /sessions/:id/transfer` | Reuses the same transfer machinery as the web UI |
| Sum usage/cost across children | `POST /sessions/usage` | Aggregate report |
| Inspect approval state | `GET /sessions/:id/approvals/pending` | Live Claude SDK question list with both `requestId` and `toolCallId` |
| Watch for a condition over a long horizon | `POST/GET /sessions/:id/watch` | Durable, restart-surviving ledger; poll instead of holding `/events`. See [`LONG-HORIZON-VALIDATION.md`](./LONG-HORIZON-VALIDATION.md) |

### Persistent Event Stream

```
GET /api/v1/sessions/:sessionId/events
```

Opens a long-lived SSE subscription that receives every normalized agent
 event for the session — including events emitted by other clients
(WebSocket, the runtime SDK, or another Internal API caller). This is
the recommended way to monitor a child session without holding the
prompt request open.

For **Claude channel-backed** parallel fan-out on the same host, treat this
endpoint as best-effort rather than perfect. If a Claude child matters more
than live progress rendering, use `/wait` + `/transcript` as the robust path.

**Response:** `Content-Type: text/event-stream`

```
event: agent_start
data: {"type":"agent_start","sessionId":"...","timestamp":...,"data":{}}

event: message_update
data: {"type":"message_update",...}

event: agent_end
data: {"type":"agent_end",...}
```

Each SSE event is one normalized event with `event:` set to the event
type and `data:` set to the bounded event JSON. The broker is a notification
bus, not a content bus: the default `INTERNAL_API_EVENT_PAYLOAD_MAX_BYTES` is
262144 bytes (`0` disables), and oversized events carry
`data.payloadTruncated { originalBytes, budgetBytes }`. For
`message_update`, the redundant full message snapshot is removed while its id,
role/stop reason and `assistantMessageEvent` delta are retained; under overload,
intermediate snapshots may be coalesced and the next delivered update reports
`data.coalescedDeltas`. Read `message_end` and `/transcript` when full content is
required.

> **2026-09-05 note:** Pi `message_update` events are now slimmed at the source
> (`server/src/pi/stream-transport.ts`) before they reach any transport — the
> `assistantMessageEvent` never carries the SDK's accumulated `partial` alias,
> for all sessions regardless of size. This tightens enforcement of the same
> documented invariant (deltas + `message_end` + `/transcript` carry content)
> and removes a mutable-reference replay-drift vector; no contract version
> change is required.

The connection stays open across multiple prompts. Up to 100 recent bounded
events are buffered per session and replayed to late subscribers on connect.
`INTERNAL_API_EVENT_RATE_LIMIT_PER_SEC` controls the per-session update rate
(default 200/s, burst 400); terminal, tool, goal and error events are never
rate-dropped. Each SSE response also bounds its outgoing buffer to 4 MiB;
exceeding that limit closes only the slow connection and releases its observer.
It does not abort an independently running or detached agent. Reconnect for
bounded replay and read `/transcript` or the run receipt for durable evidence;
replay is not a guarantee of every missed event. Heartbeats and completion
frames obey the same bound. Send `Connection: close` or simply disconnect to
unsubscribe.

**Errors:**
- `404` — Session not found

---

### Wait For Status

```
GET /api/v1/sessions/:sessionId/wait?status=idle&timeout=60000
```

Blocks until the session reaches the target status or the timeout
expires. Useful for polling-free orchestration: dispatch an async-style
prompt (or several), then call `/wait` on each.

**Query parameters:**

| Param | Values | Default | Notes |
|---|---|---|---|
| `status` | `idle`, `running` | `idle` | Target status to wait for |
| `timeout` | milliseconds (0–300000) | `60000` | Caps at 5 minutes |

**Response (200):**
```json
{
  "sessionId": "...",
  "status": "idle",
  "waitedMs": 1234
}
```

`status` is `timeout` if the target was never reached within `timeout`.

---

### Universal Transcript

```
GET /api/v1/sessions/:sessionId/transcript?scope=visible_recent
```

Returns a runtime-agnostic transcript for any runtime — the other four
runtimes from their native replay paths, Command Code sessions from their
private normalized journal —
suitable for an orchestrator that needs to read child-session results
without parsing runtime-specific files.

**Query parameters:**

| Param | Values | Default |
|---|---|---|
| `scope` | `visible_recent`, `visible_full` | `visible_recent` |
| `view` | `screen` | (unset → transcript) |
| `expand` | `tools`, `thinking` (comma-separated) | (unset) |

`visible_recent` returns the most recent 20 visible items; `visible_full`
returns the entire visible transcript.

Pass `view=screen` to instead receive a **read-only screen-view projection** —
a faithful "what the user sees by default" snapshot of the session (visible
messages, collapsed tool cards, summarized/collapsed thinking, tool groups,
skill placeholders). This is the fastest way for an agent to read what the user
sees without driving a browser. See [Screen view (`view=screen`)](#screen-view-viewscreen)
below.

Choose the read path like this:
- use plain `/transcript` for runtime-agnostic result extraction
- use `/transcript?view=screen` for operator-visible state / what the user sees
- use `/history` for replay/debug reconstruction rather than ordinary result reading

**Response (200):**
```json
{
  "sessionId": "...",
  "runtime": "claude",
  "scope": "visible_recent",
  "itemCount": 4,
  "truncated": false,
  "items": [
    { "kind": "user", "text": "Refactor this", "timestamp": 1747744000000 },
    { "kind": "tool", "text": "...", "timestamp": 1747744001000, "toolName": "Read", "toolPrimaryArg": "/path/file" },
    { "kind": "assistant", "text": "Done.", "timestamp": 1747744002000 }
  ],
  "source": {
    "sessionId": "...",
    "displayName": "Refactor this",
    "sdkType": "claude",
    "cwd": "/root/proj",
    "createdAt": "...",
    "lastActivity": "..."
  }
}
```

`kind` is `user`, `assistant`, or `tool`. Tool items include the
human-readable result text (truncated to 200 chars), the tool name, and
the primary argument (file path, command, pattern, etc.).

**Errors:**
- `404` — Session not found, or no visible transcript (empty session)

---

### Screen view (`view=screen`)

```
GET /api/v1/sessions/:sessionId/transcript?view=screen
GET /api/v1/sessions/:sessionId/transcript?view=screen&expand=tools,thinking
```

A **read-only** projection of *what the user sees by default on screen* in the
session — the resting default view you get when you open a finished session:
visible user/assistant messages, **collapsed** tool cards (output hidden),
**summarized/collapsed** thinking, **collapsed tool groups** (3+ consecutive
tools), and skill content collapsed to a `📚 Skill loaded: …` placeholder.

This is the foundation for letting an agent (Claude or a cheaper delegated
agent) read a session exactly as the user sees it, without the bloat of raw
session logs or the auth friction of driving the UI with Playwright. It is
strictly read-only — it never starts a session, sends a prompt, or writes state
— and is safe to call against a production instance.

The session resolves by **any id form** (internal id, registry path, Claude
session id, OpenCode session id, or Antigravity conversation id) — whatever the
user reads out of the Session Info box.

`expand` is a comma-separated opt-in that surfaces content that is collapsed by
default:

| Value | Surfaces |
|---|---|
| `tools` | full (truncated-to-200-char) tool output, and un-groups tool groups into individual tool items |
| `thinking` | the full thinking text behind the summarized thinking items |

All five runtimes are supported (Pi, Claude, OpenCode, Antigravity, Command Code) — including
Command Code sessions created from either the browser or the Internal API; a
thin/empty session yields a valid (empty) view rather than an error.

**Response (200):**
```json
{
  "sessionId": "...",
  "runtime": "claude",
  "view": "screen",
  "expanded": { "tools": false, "thinking": false },
  "screenView": {
    "items": [
      { "kind": "user", "text": "Refactor this", "collapsedByDefault": false, "estimatedLines": 1, "timestamp": 1747744000000 },
      { "kind": "tool_group", "text": "(3 tools)", "collapsedByDefault": true, "groupSize": 3, "estimatedLines": 1 },
      { "kind": "assistant", "text": "Done.", "collapsedByDefault": false, "estimatedLines": 1 }
    ],
    "itemCount": 3,
    "estimatedTotalLines": 3,
    "expanded": { "tools": false, "thinking": false }
  },
  "markdown": "# Screen view\n\nItems: 3\n...\n## 👤 User\n\nRefactor this\n...",
  "source": {
    "sessionId": "...",
    "displayName": "Refactor this",
    "sdkType": "claude",
    "cwd": "/root/proj",
    "createdAt": "...",
    "lastActivity": "..."
  }
}
```

`screenView.items[].kind` is `user` | `assistant` | `tool` | `tool_group` |
`thinking`. `markdown` is a stable, rendered "text screenshot" an agent can read
directly. The projection is shared with the client (`@pi-web-ui/shared`), so the
agent's view and the user's screen are defined by one body of code.

**Errors:**
- `404` — Session not found (no id form matched)

---

### Cross-Session Context Transfer

```
POST /api/v1/sessions/:sessionId/transfer
```

Transfers the visible transcript of the session into another session
(or a freshly created one), across runtimes. Mirrors the WebSocket
`transfer_session_context` message and reuses the same `TransferService`.

**Request — into an existing session:**
```json
{
  "targetSessionId": "target-uuid",
  "scope": "visible_recent"
}
```

**Request — into a new session:**
```json
{
  "createNew": true,
  "targetRuntime": "claude",
  "targetCwd": "/root/new-project",
  "scope": "visible_full"
}
```

| Field | Type | Required | Description |
|---|---|---|---|
| `targetSessionId` | string | one of targetSessionId/createNew | Existing target session |
| `createNew` | boolean | one of targetSessionId/createNew | Create a fresh target |
| `targetRuntime` | string | when `createNew` | `pi`, `claude`, `opencode`, or `antigravity` |
| `targetCwd` | string | no | CWD for new session (defaults to source CWD) |
| `scope` | string | no | `visible_recent` (default) or `visible_full` |
| `sourceDisplayName` | string | no | Label for the source in the handoff header |

**Response (200):**
```json
{
  "success": true,
  "sourceSessionId": "...",
  "targetSessionId": "new-uuid",
  "createdNewSession": true,
  "targetSessionPath": "...",
  "targetRuntime": "claude"
}
```

A successful response means the target runtime has accepted the handoff; it
does **not** wait for the target's whole agent turn to finish. The transfer
framing explicitly makes the target wait silently for the next user
instruction.

On failure the response is HTTP 400 with `success: false` and an `error`
object containing a transfer error code (e.g.
`TRANSFER_TARGET_BUSY`, `TRANSFER_EMPTY_SOURCE`).

---

### Batch Session Creation

```
POST /api/v1/sessions/batch
```

Creates up to 50 sessions in one call. Entries are dispatched with a small
bounded concurrency (4) to respect runtime capacity; results are returned in
input order regardless of completion order. Request bodies are strictly
validated: `runtime` must be one of the four supported runtimes (an unknown
runtime returns `400 INVALID_REQUEST` rather than falling back to Pi), and a
structurally invalid batch is rejected atomically before any session is created.

**Request:**
```json
{
  "sessions": [
    { "runtime": "claude", "cwd": "/root/a", "model": "sonnet", "thinkingLevel": "max", "pin": true },
    { "runtime": "opencode", "cwd": "/root/b" },
    { "runtime": "antigravity", "model": "Gemini 3.5 Flash (Medium)" }
  ]
}
```

Each entry supports runtime/model/cwd/thinking fields plus legacy
`pin`/`pinTtlSeconds`; each result echoes `pinned` / `pinnedUntil` when pinned.
**Batch creation does not currently apply source-owned `retention` leases.** Use
single-session `POST /sessions` when retention is required atomically, then fan
out prompt dispatch separately. A `retention` property may pass shared request
validation for compatibility but must not be treated as accepted or effective
on this batch route.

**Response (200):**
```json
{
  "created": [
    { "index": 0, "success": true, "sessionId": "...", "sessionPath": "...", "runtime": "claude", "model": "sonnet", "cwd": "/root/a" },
    { "index": 1, "success": false, "runtime": "opencode", "error": { "code": "SESSION_CREATE_FAILED", "message": "..." } }
  ],
  "createdCount": 1,
  "failedCount": 1
}
```

---

### Batch Prompt Dispatch

```
POST /api/v1/sessions/batch/prompt
```

Sends a prompt to up to 50 sessions in one call. Each entry
runs in `answers` mode (final text only). By default all prompts run
with bounded concurrency (4); set `parallel: false` to run them strictly
sequentially. Results are returned in input order.

This endpoint holds the request until each answer-mode item completes and
returns answer bodies in memory. For a large or long-running fan-out where the
caller may disconnect, create the sessions and dispatch individual
`verbosity=answers, detach=true` prompts with idempotency keys instead; retain
each `sessionId`/`runId` and collect results later from receipts and
transcripts.
**Request:**
```json
{
  "prompts": [
    { "sessionId": "child-1", "message": "Summarise this file", "idempotencyKey": "child-1-summarise-1" },
    { "sessionId": "child-2", "message": "Write a unit test" }
  ],
  "parallel": true
}
```

**Response (200):**
```json
{
  "results": [
    { "index": 0, "sessionId": "child-1", "success": true, "content": "...", "tokens": { "input": 10, "output": 20, "total": 30 } },
    { "index": 1, "sessionId": "child-2", "success": false, "error": { "code": "RUNTIME_ERROR", "message": "..." } }
  ],
  "successCount": 1,
  "failedCount": 1
}
```

Each entry is independently prompt-injection-checked. Missing sessions,
busy runtimes, and runtime failures are reported per-item without aborting the
batch. An idempotent retry returns `runId`, `duplicate: true`, and the current
`receipt`; duplicate batch results intentionally omit `content` because
receipts never persist transcript bodies. Fetch the session transcript if the
answer text is needed again.

---

### Aggregate Usage

```
POST /api/v1/sessions/usage
```

Sums token usage and cost across a set of sessions.

**Request:**
```json
{ "sessionIds": ["child-1", "child-2", "child-3"] }
```

**Response (200):**
```json
{
  "sessionIds": ["child-1", "child-2", "child-3"],
  "counted": ["child-1", "child-2"],
  "missing": ["child-3"],
  "totals": { "input": 27, "output": 35, "total": 62, "cost": 0.0085 },
  "perSession": [
    { "sessionId": "child-1", "runtime": "claude", "input": 20, "output": 30, "total": 50, "cost": 0.0065 },
    { "sessionId": "child-2", "runtime": "opencode", "input": 7, "output": 5, "total": 12, "cost": 0.0020 }
  ]
}
```

Sessions that cannot be found are listed under `missing` and excluded
from the totals.

---

### List Pending Approvals

```
GET /api/v1/sessions/:sessionId/approvals/pending
```

Returns the session-scoped live pending list. Claude SDK
`AskUserQuestion` entries include both accepted aliases and bounded question
metadata; answered/cancelled/expired entries disappear from the list. Other
runtime/backend combinations return an empty array.

**Response (200):**
```json
{
  "sessionId": "...",
  "runtime": "claude",
  "status": "running",
  "approvals": [
    {
      "requestId": "question-request-uuid",
      "toolCallId": "toolu_01ABC",
      "kind": "ask_user_question",
      "questions": [{"question":"Which region?","header":"Region","multiSelect":false,"options":[]}],
      "openedAt": "2026-07-29T18:30:00.000Z",
      "expiresAt": "2026-07-29T19:00:00.000Z"
    }
  ]
}
```

---



### Watch (long-horizon validation)

A **watch** is a durable, server-side standing observer on a session. It
evaluates generic, runtime-neutral conditions against the normalized event
stream and records every match to a disk-backed ledger that survives the
observer disconnecting, the session going idle, and a **server restart**. This
decouples observation from the observer's liveness: a headless validator can
register a watch, sleep for an hour, then poll for what fired — without holding
any connection open.

The restart guarantee covers both the **ledger** and the **observer**.
On boot, an `active` watch is rehydrated: conditions re-resolved, the broker
subscription re-established, subject/target pins re-acquired, the runtime
observer re-attached, and new events recorded without re-registration
(watch-defect fix, 2026-09-10). A persisted watch whose conditions can no
longer be resolved demotes to `detached` — past firings remain readable, but
new events are not recorded until the caller registers the watch again.
Downtime reconciliation fires completion-type watches whose subject settled
during the restart. A watch's default residency is a source-owned
`watch:<watchId>` claim; deleting or replacing the watch releases exactly that
claim without affecting human UI or API leases. Release any separately owned
retention lease when the long task is finished. See
[`LONG-HORIZON-VALIDATION.md`](./LONG-HORIZON-VALIDATION.md).

```
POST   /api/v1/sessions/:sessionId/watch     # register; owns one source-owned watch residency claim
GET    /api/v1/sessions/:sessionId/watch     # poll: fired conditions + ledger + snapshot
DELETE /api/v1/sessions/:sessionId/watch     # tear down
GET    /api/v1/watches/wait                  # long-poll across one or many watches (contract 1.26.0)
```

**Long-poll wait (`GET /watches/wait`, contract 1.26.0).** Blocks until at least one named watch records a firing the caller has not seen, then answers in one request — no polling loop:

```
GET /api/v1/watches/wait?ids=watch-<childA>,watch-<childB>[&timeout=<ms>][&cursor=<opaque>]
```

| Param | Meaning |
|---|---|
| `ids` | Required, comma-separated. Accepts `watch-<sessionId>` or bare session ids. Resolved all-or-nothing: any unknown id → `404 WATCH_NOT_FOUND` naming it. |
| `timeout` | Max milliseconds to block; clamped `[0, 300000]`, default 60000; junk → `400`. `204` (no body) on timeout. |
| `cursor` | Opaque `nextCursor` from a previous response. Without it, already-recorded firings are returned immediately; with it, only firings after the cursor are returned. |

Success (`200`) returns `{ fired: true, waitedMs, watches: [{ watchId, sessionId, runtime, firings[], firingCount }], nextCursor }` where each watch's `firings` contains only the new ones and `nextCursor` resumes past them. This makes delivery **at-least-once resumable**: a caller that dies or loses its connection reconnects with the last cursor and receives what it missed. Condition evaluation stays entirely server-side — pure observer watches (no `onFire`) work here exactly like polled ones; what the caller does when the request returns is the caller's own business.

**Generation preconditions (contract 1.35.0).** Read
`features.watchGenerationPreconditions` from `/capabilities`; the supported field
names are `generation`, `expectedGeneration`, and DELETE-body `expectedGeneration`.
An opaque `generation` identifies the current ledger independently of the
legacy deterministic `watchId`.

- Register `expectedGeneration:null` creates only if absent; a string replaces
  only the matching current generation; omission retains legacy unconditional
  replacement. Read and reconcile ownership before intentionally replacing.
- DELETE accepts JSON `{ "expectedGeneration":"<observed generation>" }`.
  Frame the body correctly (Node HTTP callers should set Content-Length).
  Supplied malformed, null or non-object bodies are rejected, including chunked
  requests; they never silently downgrade to unconditional deletion.
- A stale precondition returns 409 `WATCH_GENERATION_MISMATCH` and leaves the
  ledger/subscriptions/pin claims unchanged. A matching DELETE returns
  `{ "success":true, "watchId":"watch-...", "generation":"..." }`; require the
  exact generation before reporting confirmed cleanup. Missing/mismatched
  acknowledgement is ambiguous, not permission to repeat an unconditional delete.
- Generation checks and all awaited mutation steps are serialised per session
  inside WatchManager. Different sessions are independent. This is single-server
  CAS, not a distributed lock or security boundary between trusted local users.
- Detached restart preserves generation and firing history. Accepted replacement
  changes generation and resets the ledger: preserve prior evidence and reset
  the matching cursor. The new observer becomes active after candidate durability,
  before awaited claim rotation. Its response may already contain new-generation
  firings: consume them (or poll from zero), rather than baselining them away as
  historical events. Legacy migration must finish durably before successful
  initialisation; failed writes are retried rather than acknowledged from cache.

**Register body (legacy omission shown; add a precondition for CAS):**
```json
{
  "conditions": [
    { "id": "sentinel", "type": "text", "contains": "GOAL-OK" },
    { "type": "event_type", "eventType": "session_compaction" },
    { "type": "tool", "toolName": "Bash", "phase": "end", "argIncludes": "PASS" }
  ],
  "pin": true,
  "label": "goal-survives-compaction",
  "onFire": {
    "type": "prompt",
    "targetSessionId": "<parent-session-id>",
    "message": "Child {{sessionId}} fired {{conditionId}} ({{eventType}}) — inspect and continue.",
    "mode": "follow_up",
    "maxWakeups": 1,
    "cooldownSeconds": 60
  }
}
```

Condition types (all generic): `event_type` (`eventType` + optional `dataMatch`),
`tool` (`toolName`, `phase`, `argIncludes`), `text` (`contains` or
`pattern`/`patternFlags`, `source`; with the default `source: "assistant"` it
matches assistant text only — never a user prompt echo — and fires once per
occurrence, contract 1.47.1). Common fields: `id` (auto `c0`,`c1`,…),
`once` (default `true`). Registering owns a source-owned `watch:<watchId>`
residency claim by default so idle eviction cannot kill the subject mid-watch;
it does not consume or release a human Web UI pin slot.

**Server-side deadline (`deadline`, contract 1.47.0).** `{ "type": "deadline",
"afterSeconds": N }` (integer 1..86400) is a timer, not an event predicate: it
fires exactly once N seconds after registration and records a normal firing
with `eventType: "deadline"` (evidence names the due instant). It works with
`onFire` (a managed parent's model-free backstop) and for pure observers via
`GET /watches/wait`. The condition echoes its persisted due instant as `dueAt`
(epoch ms); after a restart a pending deadline re-arms for the same instant, and
one that fell due while the server was down fires on boot with `reconciled:
true`. It never dispatches anything to the subject and never marks it busy.
`once:false` is rejected (400). Mixed with other conditions it follows the
normal rules: a pure-observer watch completes only when every one-shot
condition has fired, so an `agent_end` + `deadline` backstop watch records the
deadline firing too unless you delete the watch after the child ends (with
`onFire`, `maxWakeups` bounds the wakes).

```json
{ "conditions": [ { "id": "done", "type": "event_type", "eventType": "agent_end" },
                  { "id": "backstop", "type": "deadline", "afterSeconds": 900 } ] }
```

**Fire if already settled (`fireIfSettled`, contract 1.47.0).** A completion
watch registered after the child already finished would otherwise wait
forever. With `"fireIfSettled": true` (default `false`), registration checks
the subject: when it is idle (runtime not running) AND its most recent run
receipt is terminal (`completed`, `failed`, `cancelled`, `interrupted`), each
completion-type condition — `event_type` with `eventType` `agent_end` or
`goal_end` — records one immediate firing marked `reconciled: true` (and
`onFire` dispatches as for any firing). Conditions with a `dataMatch` are
skipped (the predicate cannot be verified from state) and listed in
`skippedConditionIds`. The 201 response then carries:

```json
"fireIfSettled": { "requested": true, "settled": true, "lastRunId": "…", "lastRunStatus": "completed",
                   "firedConditionIds": ["c0"] }
```

When not settled, `settled: false` with `reason` (`busy`, `no_runs`,
`last_run_not_terminal`, `settlement_unavailable`) and nothing is recorded; the
watch keeps observing live events as usual. A subject that has never run
through the Internal API (no receipts) is reported `no_runs`. `goal_end`
caveat: an idle session with a terminal last run may still have a goal
between turns — prefer a `dataMatch`-free `agent_end` for plain completion.

**Opt-in wake (`onFire`, contract 1.22.0).** Without `onFire` a watch is a pure
observer. With it, the first (policy-permitted) condition firing dispatches a
*detached, receipted prompt* to `targetSessionId` — the runtime-agnostic
parent-wake: watch the child, wake the parent. This mirrors the Pi subagent
extension's `sendUserMessage(..., { deliverAs: 'followUp', triggerTurn: true })`
across sessions and runtimes: the target can be any managed runtime (Pi, Claude,
OpenCode, Antigravity, Command Code), regardless of the child's runtime.

- `targetSessionId` must exist and must differ from the watched session — a
  self-target is a `400` (an idle session produces no events to act on; a
  streaming one would self-continue), a missing target is a `404`.
- The dispatch takes the same path as `POST /sessions/:id/prompt`: run
  receipts, admission control (`P2`), and prompt-injection detection on the
  composed message. It is always detached — the watch never blocks on the
  model turn; poll the returned `runId` via the run-receipt route.
- `mode: "follow_up"` remains the default: it queues on a busy Pi target and
  idle-promotes to a plain prompt. `mode: "prompt"` refuses a busy target.
  Contract 1.32.0 adds opt-in `mode: "steer"`: a busy Pi or SDK-backed Claude
  target receives the wake in its active turn at the next tool boundary, while
  an idle target promotes to a plain prompt. Other busy runtimes fail honestly.
- `maxWakeups` (default 1, 1–10) bounds budget-consuming outcomes over the
  watch's life. Dispatched attempts and permanent failures consume it;
  transient failures do not and receive exactly one in-memory retry after
  `cooldownSeconds` (default 60, 0–3600). A `once: false` streaming text
  condition cannot machine-gun the target: later firings are recorded as
  `suppressed` with the reason.
- The target is pinned with a source-owned `watch-target:<watchId>` claim by
  default (`pinTarget: false` opts out) and released when the watch is deleted,
  replaced, or reaches terminal `done`; the source `watch:<watchId>` claim is
  also released on `done`. Pi rehydrates idle sessions on demand, but e.g.
  OpenCode evicts unpinned idle sessions, and the whole point is that the parent
  survives until the wake.
- `message` placeholders: `{{conditionId}}`, `{{eventType}}`, `{{sessionId}}`,
  `{{firedAt}}` (ISO). `{{evidence}}` is interpolated **only** with
  `includeEvidence: true` — evidence is child-controlled text (guarded by
  prompt-injection detection, but excluded by default).
- After a server restart the watch reloads `detached` as before; re-register to
  resume observation and wake capability. Recorded `wakeAttempts` survive.

**Poll response (200):**
```json
{
  "watchId": "watch-...",
  "generation": "<opaque-generation>",
  "sessionId": "...",
  "runtime": "pi",
  "status": "active",
  "pinned": true,
  "conditions": [ { "id": "sentinel", "type": "text", "fired": true, "fireCount": 1, "firstFiredAt": 1747744002000 } ],
  "firings": [ { "conditionId": "sentinel", "firedAt": 1747744002000, "eventType": "message_update", "evidence": "…GOAL-OK…" } ],
  "firingCount": 1,
  "pendingConditionIds": [],
  "allFired": true,
  "snapshot": { "status": "idle", "eventCount": 12, "toolCallCount": 2, "sawAgentEnd": true }
}
```

`GET ...?sinceIndex=N` returns only firings after the caller's last poll;
`firingCount` stays the absolute total. `status` is `active` (rehydrated
across a restart — conditions re-resolved, broker re-subscribed, pins
re-acquired, and it keeps observing), `detached` (its persisted conditions can
no longer be resolved, so past firings stay readable but new ones need a
re-register), `done` (all one-shot conditions fired, no wake work remains,
watch-owned claims released, ledger still readable), or `closed`. A successful
replacement registration also carries `replaced: true`. When `onFire` is
registered, the response echoes it and carries `wakeAttempts[]`:

```json
{
  "onFire": { "type": "prompt", "targetSessionId": "...", "mode": "follow_up", "maxWakeups": 1, "cooldownSeconds": 60, "pinTarget": true, "includeEvidence": false },
  "wakeAttempts": [
    { "attemptedAt": 1747744010000, "targetSessionId": "...", "status": "dispatched", "conditionId": "sentinel", "deliveryKind": "deferred-follow-up", "runId": "..." }
  ]
}
```

`wakeAttempts[].status` is `dispatched`, `failed` (with `errorCode`, e.g.
`SESSION_BUSY`, `PROMPT_INJECTION`, `ADMISSION_CAPACITY_EXHAUSTED`,
`SESSION_NOT_FOUND`), or `suppressed` (with `reason` `max_wakeups_reached`,
`cooldown`, or `steer_pending`). A successful attempt carries `deliveryKind`:
`turn` and `deferred-follow-up` also carry a receipted `runId`; `steer` joins the
existing target run and therefore has no new `runId`. At most the last 50
attempts are kept in the ledger.

**Errors:**
- `400` — empty `conditions`, an invalid regex `pattern`, a malformed
  `onFire` action, or an `onFire.targetSessionId` that targets the watched
  session itself. Also (2026-10-04 fix) any condition that could never match:
  an **unknown condition `type`** (valid types are exactly `event_type`,
  `tool`, `text`, `deadline` — an event name such as `goal_end`/`goal_state`/
  `agent_end` is the `eventType` **field** of an `event_type` condition, never
  the `type` itself; likewise `text_match` is not a type — use `text`), an
  `event_type` condition without a non-empty `eventType`, or a `text`
  condition with neither `contains` nor `pattern`. Before this fix such
  conditions registered silently (201) and never fired; a ledger persisted by
  an older server rehydrates them as `detached`, visible via GET.
- `409 WATCH_GENERATION_MISMATCH` — conditional mutation did not match the current generation
- `404 WATCH_NOT_FOUND` — no watch registered (GET/legacy DELETE)
- `404 SESSION_NOT_FOUND` — session does not exist (POST), or the
  `onFire.targetSessionId` does not exist

> **Watch subjects include Command Code (contract 1.23.0).** A `commandcode-*`
> session can be the observed child: its turns reach the watch from every
> source (Internal API dispatch, browser, follow-ups) via a service-level
> observer attached at registration, and the subject is pinned through the
> Command Code service. Command Code sessions are equally valid as
> `onFire` wake targets (parents).

---

### Source-owned session retention (persistent, time-bounded)

Retention has three deliberately separate layers:

1. **Durable retention** preserves recoverability metadata/files without forcing
   a runtime object to remain loaded.
2. **Resident retention** adds a source-keyed runtime keepalive claim.
3. **Execution admission** is separate again; a retained session still needs a
   turn permit from the capacity controller.

```text
POST /api/v1/sessions
  {"runtime":"claude","retention":{"mode":"resident","ttlSeconds":7200,"ownerId":"attempt-123"}}
POST /api/v1/sessions/:id/control
  {"action":"renew_retention","retentionLeaseId":"<uuid>","ownerId":"attempt-123","pinTtlSeconds":3600}
POST /api/v1/sessions/:id/control
  {"action":"release_retention","retentionLeaseId":"<uuid>","ownerId":"attempt-123"}
```

Each successful acquisition returns `{leaseId,mode,ownerId,expiresAt}`. Several
conductors may hold independent leases on one session. Releasing or expiring one
lease removes only its own runtime claim; the effective `pinned` projection stays
true while any resident Web UI/API/watch claim remains.

Leases default to 24 hours, are capped at seven days, persist under
`~/.pi-web-ui/pins/`, renew by lease id, expire automatically, and survive
restart. `ownerId` is a cooperative correctness guard for trusted local clients,
not security isolation. A `resident` lease may be lazily reapplied when a Pi
session is rehydrated; `durable` never forces eager startup residency.

The **five-session-per-runtime maximum applies only to human Web UI pins**. API
and watch claims do not consume those slots. Watch registration owns a separate
`watch:<watchId>` claim and DELETE watch releases that exact claim. Legacy
`pin`/`unpin` remain supported as Internal API-owned compatibility leases.

Explicit session DELETE overrides retention: it aborts/disposes the runtime,
clears API leases, deletes persisted session files, and removes registry state.

Combine resident retention with [detached dispatch](#detached-fire-and-forget-dispatch)
for a bounded "dispatch and check back" workflow, and use `/capacity` before
prompting. Prefer `durable` when later recovery is enough and permanent residency
would waste memory.

---

### Detached (fire-and-forget) dispatch

```
POST /api/v1/sessions/:sessionId/prompt      # { "message": "...", "detach": true }
```

`detach: true` runs the normal pre-flight checks (session exists, not busy,
prompt-injection scan), **starts the turn, and returns `202 Accepted`
immediately** without waiting for it to complete:

```json
{ "sessionId": "a1b2c3d4-...", "runId": "7d7b1d9d-1a32-4c7a-9bd0-000000000001", "detached": true, "status": "accepted" }
```

The turn keeps running server-side — a disconnected request does **not** abort
it — and every event still flows into the broker, so `GET /sessions/:id/events`
and `GET /sessions/:id/transcript` observe progress whenever you look. This is
exactly how the long-horizon runner dispatches seeds, promoted to a declared
contract.

Rules:

- Only valid with `verbosity=answers` (streaming needs the connection). Any other
  verbosity with `detach:true` returns `400 INVALID_REQUEST`.
- Still subject to the busy check — a session processes one prompt at a time.
- Read results later via `GET /sessions/:id/info` (`status: idle|running`) and
  `GET /sessions/:id/transcript`.
- Do not substitute `verbosity=tasks` or `full` and then close the connection:
  those are streaming supervision modes, and a client disconnect cancels the
  run and aborts the runtime. Use detached `answers` mode when disconnect
  survival matters.

---

### Abort Session

```
POST /api/v1/sessions/:sessionId/abort
```

Cancels a running prompt.

**Response (200):**
```json
{ "success": true }
```

**Errors:**
- `404` — Session not found

---

### Delete Session

```
DELETE /api/v1/sessions/:sessionId
```

Removes the session from the registry. If the session is running, it will
be aborted first.

For Pi sessions the delete disposes the runtime through the manager's
tear-down funnel, which first emits one **bounded `session_shutdown`
event** (reason `quit`, 5 s bound) to the session's extensions —
background-shell processes are killed, goal-engine/watch-wake timers are
cleared and memory state is saved before the SDK object is released and
the backing session file is unlinked (B5, finding F1). The response
shape and statuses are unchanged; DELETE latency can include up to the
emission bound when extensions have shutdown handlers.

**Response (200):**
```json
{ "success": true }
```

**Errors:**
- `404` — Session not found

---

## Goal Function (contract 1.27.0)

A **goal** is a durable objective the harness keeps working toward across
runs. Unlike an ordinary prompt — whose steering text can rot through
compaction — the goal text survives compaction on every supported runtime
(Pi re-injects it, Claude restores it from transcript attachments, the
Command Code goal-runner mod re-appends it every round). Goals are the
strongest primitive for long-horizon children: fewer parent check-ins, and
a watchable terminal event instead of per-run `agent_end` churn.

### Runtimes and honest semantics

| Runtime | Start | Pause | Resume | Clear | Notes |
|---|---|---|---|---|---|
| pi | `/goal "objective" …` | `/goal pause-now` (works **mid-run** — slash commands pass through on busy sessions) | `/goal resume` | `/goal clear` | Completion optional verification via `verifyCommand` |
| claude | `/goal <condition>` (CLI loop blocks until the goal settles) | **server-side**: disarms auto-continue | **server-side**: re-arms + continuation prompt | `/goal clear` | SDK backend only on the Internal API (contract 1.46.0 — other backends answer `403 CLAUDE_BACKEND_NOT_ALLOWED`). Verifier verdicts live in transcript `goal_status` attachments |
| commandcode | goal-runner mod arms at the next run | **server-side**: control file; the mod early-stops | **server-side**: re-arm + continuation run | **server-side**: control file + record | `verifier=command` (deterministic) or `model` (sub-model judge) or `both`. Mod state file = truth channel |
| antigravity (contract 1.38.0) | `POST /goal {action:"start"}` arms the server-side store and dispatches a goal prompt; `/goal <objective>` typed at the prompt boundary (HTTP or WebSocket) is intercepted as goal control — even while busy | **server-side**: disarms the sweeper (the in-flight turn still settles) | **server-side**: re-arms + continuation prompt | **server-side**: store record | No native CLI goal — fully server-owned: a turn-driven sweeper verifies each completed turn via `verifyCommand` (exit 0 = achieved) or the `GOAL_STATUS: ACHIEVED` self-report sentinel, then continues while unmet (budget `maxTurns` ≤ 100). A completed turn finalized with a provider error is an **error strike** (contract 1.58.3): it consumes no run and is never verified; strikes 1–2 retry the continuation and three consecutive strikes pause the goal with `pausedReason: "error"` — `resume` re-arms with a fresh three-strike window |
| devin (contract 1.68.0) | `POST /goal {action:"start"}` arms the server-side store and dispatches a goal prompt; `/goal <objective>` typed at the prompt boundary (HTTP or WebSocket) is intercepted as goal control — even while busy | **server-side**: disarms the sweeper (the in-flight turn still settles) | **server-side**: re-arms + continuation prompt (queued through the FIFO follow-up when the session is busy) | **server-side**: store record | The antigravity server-owned manager mirrored with Devin names (`devin-goal.ts`): turn-driven sweeper, `verifyCommand` exit 0 or the `GOAL_STATUS: ACHIEVED` sentinel, error strikes and `maxTurns` ≤ 100 budget exactly as antigravity; control records under `<DEVIN_SESSION_DIR>/goal-control/` |
| opencode | out of scope (OpenCode keeps its own server bridge via the goal-engine plugin) | | | | `supported:false` |

**Antigravity control is honest about a busy session (2026-09-15).** A goal
control action owns the ledger, not the runtime: `start` and `resume` write the
store first, and the prompt they dispatch is a best-effort kick. When that
dispatch is refused with `409 SESSION_BUSY`, the action has *already succeeded* —
the session is still finishing a turn, and the turn-driven sweeper continues from
it — so both answer `200` with a note saying so rather than failing the control
command with a forwarded refusal. This matters because `antigravityService.isRunning()`
is not the only busy definition: the prompt pipeline also holds a per-session
dispatch token for a detached turn until that turn's run receipt terminalises,
so a control action arriving in that window sees "idle" and a refusal at the same
time. Every other dispatch refusal (400/409-idempotency/500) is still forwarded
verbatim, and `resume`'s 409 "no goal is armed for this session" (no record, or a
cleared one) is unchanged.

Canonical status vocabulary: `idle` (no goal) · `running` · `wrapping_up` ·
`paused` (with `pausedReason`) · `suggested` (contract 1.28.0 — `8d18f41` 2026-08-30 — an agent has
proposed a goal via the Pi extension's suggestion flow and is awaiting
explicit owner approval; `GET /goal` and `goal_state` report `{ status:"suggested", objective:"<proposed>" }`, `runtimeState.pendingSuggestion` is carried verbatim, nothing is running, and no `goal_end` fires) · `achieved` · `cleared` · `failed` ·
`unknown`. Terminal transitions (`achieved`/`failed`/`cleared`) additionally
emit a `goal_end` event — the one worth watching. Copy of the contract description (`INTERNAL-API-CONTRACT.md:39-42`): "`GET /api/v1/sessions/:id/goal` (and `goal_state` broker events) now report `status: \"suggested\"` with the suggested `objective` when the Pi extension records a `pendingSuggestion` on an otherwise idle goal — an agent has proposed a goal and is waiting for explicit owner approval. `suggested` is **not** terminal (no `goal_end` fires); transitions from it behave like any fresh goal start or clear." The extension's completion-status parser now also tolerates a trailing `Progress:` annotation after the status marker (e.g. `**Status: GOAL_ACHIEVED** — Progress: 5/5`), fixing goals that never stopped when the agent appended progress on the marker line.

### GET /api/v1/sessions/:id/goal

Runtime-neutral projection. Unsupported runtimes answer `supported:false` —
never a guess.

```json
{
  "sessionId": "…", "runtime": "pi",
  "supported": true,
  "status": "running",
  "objective": "Process 160 species datasets",
  "runs": 3, "maxRuns": 20,
  "verification": { "status": "passed", "command": "test -f done", "message": null },
  "lastReason": null,
  "spend": { "inputTokens": 37673, "usd": 0.0047 },
  "budget": { "tokens": 5000000, "usd": null },
  "startedAt": 1787837689128, "completedAt": null,
  "pausedReason": null,
  "autoContinue": true,
  "goalId": "goal_3f9a1c0b7d2e4a68",
  "runtimeState": { }
}
```

`goalId` (contract 1.62.0) is the stable identity of the current goal: minted
once at goal start (every runtime), persisted across restarts, and returned by
`POST /goal {"action":"start"}`. After a clear/achieve it keeps naming the goal
that just ended until the next start mints a new one.

`runtimeState` is the verbatim native state (Pi goal JSON, the last Claude
`goal_status` attachments, or the Command Code goal-runner mod state) for
consumers that want more than the projection.

### POST /api/v1/sessions/:id/goal

```json
{ "action": "start", "objective": "…", "maxTurns": 20, "verifyCommand": "test -f done", "minReviews": 1, "budgetTokens": 500000, "budgetUsd": 4.5 }
```

`action` is `start | pause | resume | clear`; `start` requires a non-empty,
single-line `objective` (≤4000 chars). Every action dispatches through the
standard prompt pipeline (prompt-injection checked, receipted, admitted) and
responds:

```json
{ "sessionId": "…", "runtime": "pi", "action": "start", "accepted": true,
  "receipt": { "runId": "…", "status": "completed", "dispatchMode": "prompt" },
  "goal": { } }
```

Read the response's `receipt` correctly: on Pi a `start` receipt completes at
the **command boundary** while the goal loop owns subsequent `agent_end`
events; on Claude the goal prompt is dispatched **detached** and the CLI loop
holds `query()` open until the goal settles. Either way: poll `GET /goal` or
watch `goal_end` — never treat the start receipt as "goal done".

**Busy Pi sessions answer promptly (contract 1.58.2).** A `start` on a busy Pi
session no longer holds the HTTP response until the running turn settles (the
engine's start handler waits for idle; wave 3 held one POST ~38 minutes). The
preflight and the dispatch form one acceptance boundary: the route answers as
soon as the inner prompt pipeline either refuses — the refusal's status,
`Retry-After` and body are forwarded verbatim (compaction starting between the
route's preflight and the dispatch, admission capacity, draining, receipt
failure) — or passes its last pre-dispatch refusal point (the run receipt is
started and the runtime dispatch is about to begin). It never waits for the
busy turn or the goal to finish. The answer carries the same accepted shape,
`receipt: null` (the inner run belongs to the detached-from-response dispatch)
and the projection read at response time. The composed `/goal …` command still
rides the running turn as an attached slash pass-through: the engine persists
the goal file at the command boundary, so the goal starts when the session
settles — poll `GET /goal` or watch `goal_state`/`goal_end`. Pause/resume/clear
behave exactly as before.

A non-blank Pi extension `pauseReason` is projected through `pausedReason` and
`lastReason` from contract 1.35.0; pending questions and error classifications
retain their precedence. This does not change the terminal vocabulary.

When starting a new goal on a reused session, clearing the old goal can emit
`goal_end` before the new start. A one-shot unfiltered watcher can therefore be
consumed too early. Filter the exact new `objective` with `dataMatch` and retain
repeated matches, or reconcile repeated terminal events against the saved goal
identity. Also watch a filtered paused `goal_state`/question sentinel; terminal
clear may omit the objective, so retain an independent recovery backstop.

### Child-orchestration surfacing (contract 1.34.0)

Child orchestration — harness background subagents, Internal-API children, and
durable watches — is surfaced on the **parent** session's event stream and in
the browser. All additions are presentation-only: wake, steer, and prompt
semantics are unchanged.

**Parent linkage.** Internal API calls may identify the calling session with
the `X-Parent-Session` header (or `parentSessionId` in the create body; the
header wins). The value must resolve to a registry id or path; unresolvable
values are ignored. With no explicit identity, `POST /sessions` falls back to
correlating the newest in-flight bash tool command that references the
Internal API socket. Linked children persist `parentSessionId` in the
registry; `GET /sessions/:id` and `/info` gain additive `parentSessionId` and
`children` arrays.

Contract 1.54.0 (C5) closes the remaining silent gap: when none of the above
can attribute the caller, the server resolves it from the unix-socket
connection itself — accepted-socket inode → peer socket inode (`ss -xp`
narrowed to the Internal API socket path, full-table fallback with an explicit
maxBuffer; overflow → no linkage + a rate-limited warning) → peer-end owners
via a bounded `/proc` fd scan → bounded ancestry walk reading the session
identity the server itself sets on managed runtime subprocesses
(`PI_WEB_UI_SESSION_ID`, contract 1.47.0; `PI_SESSION_ID` for pi tool
subprocesses). Ambiguity is fail-closed: every owner must resolve, and
unanimity is required — a truncated owner set, an identity-less owner, or
divergent owners link nothing. `POST /sessions/batch` links every child the
same way (per-entry `parentSessionId`, shared header, peer fallback),
Command Code records carry their registry lineage on `GET /sessions` and in
`?parent=`, and linked children report `parentSource: "header" | "body" |
"bash" | "peer"` (create and adopt-native responses, `GET /sessions` items,
and the session detail endpoints). `GET /sessions?parent=<id-or-path>` returns
exactly that parent's children (`404 SESSION_NOT_FOUND` for an unresolvable
parent value, so a typo never masquerades as an empty list — except for a
declared native parent, see below).

**Events** (all on `/events`, watchable, and bridged to the browser):

- `background_child_state` — background-subagent state for a Pi session
  (`data`: `sessionId`, `children` — compact `ChildCardProjection[]`);
- `child_dispatched` / `child_turn_ended` — an Internal-API child linked to
  the parent was created / reached a terminal turn (`data`: `sessionId`,
  `child` projection);
- `watch_registered` / `watch_fired` — a watch armed from the parent session
  registered / its wake dispatched successfully (`watch_fired` carries the
  wake `deliveryKind`).

**Usage pattern** (parent links itself so its orchestrator sees the child):

```bash
curl --unix-socket $SOCK -X POST /api/v1/sessions \
  -H "Authorization: Bearer $TOK" -H 'content-type: application/json' \
  -H "X-Parent-Session: $PI_SESSION_ID" \
  -d '{"runtime":"pi","model":"zai/glm-5.3-flash","cwd":"/tmp/work"}'
```

The Pi `watch-wake` extension sends the header automatically, and Pi bash
tools expose `PI_SESSION_ID`/`PI_PROVIDER`/`PI_MODEL` so skill-taught curl
calls can do the same.

#### Native parent linkage (contract 1.63.0)

A parent that is **not** a Pi Web UI session — a native Claude Code CLI
session, a Remote Control parent, any harness outside this server — could
never be named: an `X-Parent-Session` value that does not resolve to a
registry id or path is silently ignored, so its Internal-API children carried
no server-side link at all. Since 1.63.0 the caller can declare the parent
explicitly:

```bash
curl --unix-socket $SOCK -X POST /api/v1/sessions \
  -H "Authorization: Bearer $TOK" -H 'content-type: application/json' \
  -d '{"runtime":"pi","model":"zai/glm-5.3-flash","cwd":"/tmp/work",\
"parentSessionId":"<native-session-uuid>","parentKind":"native"}'
```

- Accepted on `POST /sessions`, each `POST /sessions/batch` entry,
  `POST /sessions/:id/adopt` and the `action: "adopt"` control lane. The
  marked `parentSessionId` must be a bare opaque id (≤ 128 chars, no
  separators, no `..` — never a path); `parentKind` without `parentSessionId`
  is a `400 INVALID_REQUEST` on every surface. The marker is **body-scoped**:
  it names the body `parentSessionId`, and a resolvable `X-Parent-Session`
  header wins as a managed, header-sourced link with the full
  `child_dispatched` fan-out (the mark is ignored).
- The value is **not** resolved against the registry. It is persisted as
  `parentSessionId` + `parentSource: "declared"` (a fifth enum member) and
  surfaces on every lineage surface: the create response, `GET /sessions`
  items, `GET /sessions/:id` and `/info`.
- `GET /sessions?parent=<native id>` returns the declared children (the value
  matches by identity). An unknown value that no child declares still 404s.
- No `child_dispatched` fan-out and no `child_turn_ended` subscription fire
  for a declared parent — it has no broker key; the linkage is display-only
  metadata, exactly like managed linkage.
- Unchanged: an **unmarked** unresolvable `X-Parent-Session` or body
  `parentSessionId` is still silently ignored on create/batch (1.34.0
  semantics) and still a 404 on adopt (1.40.0 semantics), and a resolvable
  `X-Parent-Session` header still wins over a native-marked body value on
  every surface.
- Advertised on `GET /capabilities` as `features.nativeParentLinkage`.

### Pi goal truth (contract 1.45.0)

On Pi the API verifies at the command boundary that a goal action actually applied (the
extension persists synchronously before its command returns). A command that ran but did
not apply — the classic shape: a fenced goal-engine refuses mutation with only a warning
toast — answers **`409 GOAL_ACTION_NOT_APPLIED`** with `observedGoal`, `extensionWarnings`
(the extension's own notify text) and a `failed` receipt. This is a deliberate behaviour
change: before 1.45.0 the same call answered `200 accepted:true` with a `completed`
receipt. Honest no-ops answer `200` with `applied:false` plus a `reason`
(`already_inactive` for clear on an inactive/achieved goal, `already_paused`, `not_paused`);
a verified start carries `applied:true`. Busy-session queued commands keep the 1.27.0
accepted shape, because the goal state may legitimately lag the queued command mid-run.

### Goal events + watches

Every goal state transition publishes normalized events to the broker:

- `goal_state` — the full projection after each change;
- `goal_end` — once per transition into `achieved`/`failed`/`cleared`.

**Goal identity (contract 1.62.0).** Every `goal_state` and `goal_end` carries a
top-level `goalId` in `data`. A new goal on a reused session gets a new id; the
clear of an old goal carries the OLD id, so a watch on the new goal is not woken
by it (`dataMatch` is shallow and top-level):

```json
{"conditions":[{"type":"event_type","eventType":"goal_end","dataMatch":{"goalId":"goal_3f9a1c0b7d2e4a68"}}]}
```

A run that terminalised `NEVER_STARTED` (including a steer that never joined a
turn) produces **no** `goal_end`; only the run-level `agent_end` flagged
`runNeverStarted` fires, and a pending `goal_end` condition stays armed.

**Stalled goals (contract 1.62.0).** A goal whose status is `running` while its
session has shown no activity for `GOAL_STALL_MINUTES` (default `10`; values
below `2` are raised to `2`) emits one `goal_state` per stall episode with
top-level `stalled: true` and `stalledForMs` (the status stays `running`; no new
status value). The episode is re-armed when the session is active again. Watch
for it with:

```json
{"conditions":[{"type":"event_type","eventType":"goal_state","dataMatch":{"stalled":true}}]}
```

Detection arms once a `running` goal has been observed since boot (a goal state
event or a goal read); a stalled event is never itself counted as activity.

Both appear on `/events` (stream and `?mode=snapshot`), are bridged to the
browser goal surface, and are watchable:

```bash
# Parent wake on goal completion (long-horizon orchestration pattern)
curl --unix-socket $SOCK -X POST /api/v1/sessions/$CHILD/watch \
  -H "Authorization: Bearer $TOK" -H 'content-type: application/json' \
  -d '{"conditions":[{"type":"event_type","eventType":"goal_end"}],
       "onFire":{"type":"prompt","targetSessionId":"'$PARENT'","message":"child goal ended"}}'
```

Claude auto-continue (server-side loop that re-prompts an unmet, idle goal)
is bounded and env-tunable: `CLAUDE_GOAL_AUTO_CONTINUE=false` disables it;
`CLAUDE_GOAL_AUTO_CONTINUE_MAX_NUDGES` (default 20),
`..._BASE_BACKOFF_MS` (30s), `..._MAX_BACKOFF_MS` (10m), `..._SWEEP_MS`
(30s) tune it. Budget exhaustion marks the goal `failed` with
`pausedReason: "budget"` and emits `goal_end`.

#### Wave K: one automatic continue after a restart interruption (contract 1.60.0)

A Pi goal child whose run was cut off by a **restart** continues ONCE without
any parent action. Continueable states are exactly two: a goal `running` on
disk with no live turn (an orphan), and a `paused` goal whose
`pausedReason` is `restored_on_session_start`, each inside the scope below.
`wrapping-up` is never continued (`/goal pause` writes it while a run is busy —
explicit intent).

Everything else ends as before wave K: **provider aborts are not continued**
(the K1 classifier documents `provider_abort` as a cause, but nothing
auto-continues on it); an explicit `pause`/`pause-now`, a question, a budget or
turn limit, a governor or environment-fault pause, a verification failure, a
real tool error, and a parent `clear` all keep their pre-wave behaviour.

**Scope (R1).** Only Internal API goal children: registry origin
`internal-api` (or a `parentSource`), last activity inside the previous server
lifetime (bounded at 6 h before the restart) or announced by the prior
drain/receipts, runtime Pi, and not busy. Browser- and CLI-origin sessions keep
their existing behaviour.

**Visibility.** A non-continued in-scope stop surfaces at once as a
`goal_state` event with `status: "paused"`, `pausedReason: "interrupted"` and
the additive `interruption` object (`{ cause, source, detectedAt,
continueCount, autoContinued?, continueNote?, inFlightToolCall? }`). Causes:
`restart_interruption`, `rehydrate_pause`, `second_transient`,
`continue_failed`, `unsupported_runtime` (non-Pi, boot sweep only). No new
top-level canonical status exists; the projection overlay is bound to the
goal's fingerprint, persists across restarts, and clears when the goal file
changes, so an ordinary `POST /goal {"action":"resume"}` keeps working.

**Delivery (C1).** The continue dispatches as a detached prompt
(`{"message": …, "mode": "prompt", "verbosity": "answers", "detach": true,
"idempotencyKey": …}`) through the normal prompt pipeline with a marker-derived
idempotency key. 200/202 is accepted; a definite pre-acceptance refusal
(400/404/409, or 429/503 with `Retry-After`) releases the claim and retries
inside a 10-minute window; anything else (other 5xx, timeout) is ambiguous and
CONSUMED — the continue is never replayed, and the stop becomes visible
(`continue_failed`). A claim or corrupt marker found at a later boot is
likewise consumed, never replayed.

**Truthful events (C5/C6).** The auto-continue `goal_state` is published only
after verification — the same goal fingerprint reading `running` (or already
terminal on the same fingerprint: a completed continue) — and its data carries
TOP-LEVEL `autoContinued: true` plus the nested `interruption` object.
Watch with:

```json
{"conditions":[{"type":"event_type","eventType":"goal_state",
                "dataMatch":{"autoContinued":true}}]}
```

(`dataMatch` is a shallow top-level match; the dotted
`interruption.autoContinued` form cannot fire.) A visible stop is matched by
`dataMatch {"status":"paused","pausedReason":"interrupted"}`.

**Suppression (R5/C4).** A session with a CONFIRMED auto-continue (verification
succeeded, current goal fingerprint, this boot) gets no synthetic `goal_end`
from the restart reconciliation; delivered-but-unverified continues never
suppress. The parent is woken once, at the real end.

**Runtimes.** Pi only. Claude, Antigravity and Command Code are unsupported:
the boot sweep emits the visible `interrupted` state (cause
`unsupported_runtime`) for a silently active non-Pi goal; terminal and
explicitly paused non-Pi goals are untouched.

### Create-with-goal

`POST /sessions` and `POST /sessions/batch` accept an optional `goal` object
(`objective` required; `maxTurns`, `verifyCommand`, `minReviews`,
`budgetTokens`, `budgetUsd`, `modelVerifier`, `autoContinue` optional). Pi
and Claude dispatch detached immediately; Command Code arms the goal for its
first prompt. OpenCode/antigravity reject with `400`. Arming failure never
fails the create — the response reports `goal: {armed: false, error}`.

`GET /sessions/:id/info` carries the same `goal` projection, so a parent
polling `/info` sees goal status without a second call.

---

## End-to-End Example

### Python: Simple voice-chat style usage

```python
import socket, json, os

SOCKET = os.path.expanduser("~/.pi-web-ui/internal-api.sock")
TOKEN = open(os.path.expanduser("~/.pi-web-ui/internal-api-token")).read().strip()

def request(method, path, body=None):
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.connect(SOCKET)
    body_str = json.dumps(body) if body else ""
    req = f"{method} {path} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {TOKEN}\r\nContent-Type: application/json\r\nContent-Length: {len(body_str)}\r\n\r\n{body_str}"
    sock.sendall(req.encode())
    resp = b""
    while True:
        chunk = sock.recv(4096)
        if not chunk: break
        resp += chunk
    sock.close()
    _, body = resp.split(b"\r\n\r\n", 1)
    return json.loads(body)

# 1. List available models
models = request("GET", "/api/v1/models")
print("Claude models:", [m["id"] for m in models["models"]["claude"]])

# 2. Create a session
session = request("POST", "/api/v1/sessions", {
    "runtime": "claude",
    "model": "sonnet",
})
print(f"Session: {session['sessionId']}")

# 3. Ask a question (answers mode — just the final text)
result = request("POST", f"/api/v1/sessions/{session['sessionId']}/prompt", {
    "message": "What is the capital of France?",
    "verbosity": "answers",
})
print(f"Answer: {result['content']}")

# 4. The same session now appears in the Pi Web UI sidebar!
```

### Node.js: Full-verbosity streaming consumer

```typescript
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';

const SOCKET = `${os.homedir()}/.pi-web-ui/internal-api.sock`;
const TOKEN = fs.readFileSync(`${os.homedir()}/.pi-web-ui/internal-api-token`, 'utf8').trim();

function streamPrompt(sessionId: string, message: string, onEvent: (event: any) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      socketPath: SOCKET,
      path: `/api/v1/sessions/${sessionId}/prompt`,
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
        'Accept': 'text/event-stream',
      },
    }, (res) => {
      let buffer = '';
      res.on('data', (chunk: Buffer) => {
        buffer += chunk.toString();
        // Parse SSE events
        const lines = buffer.split('\n');
        buffer = lines.pop() || ''; // keep incomplete line
        for (const line of lines) {
          if (line.startsWith('data: ')) {
            const data = JSON.parse(line.slice(6));
            onEvent(data);
            if (data.type === 'agent_end') resolve();
          }
        }
      });
      res.on('end', resolve);
    });

    req.on('error', reject);
    req.write(JSON.stringify({ message, verbosity: 'full' }));
    req.end();
  });
}

// Usage
const session = { sessionId: 'abc-123' };
await streamPrompt(session.sessionId, 'Build a todo app', (event) => {
  if (event.type === 'tool_execution_start') {
    console.log(`🔧 ${event.toolName}: ${event.args?.command || ''}`);
  } else if (event.type === 'message_update') {
    process.stdout.write(event.text || '');
  }
});
```

## Error Format

All errors follow this shape:

```json
{
  "error": "Human-readable message",
  "code": "SESSION_NOT_FOUND"
}
```

Actionable errors may also include additive `hint` (next step) and `docs`
(anchor) fields — existing consumers can ignore them.

**Common error codes:**

| Code | HTTP Status | Meaning |
|---|---|---|
| `UNAUTHORIZED` | 401 | Missing or invalid API key |
| `SESSION_NOT_FOUND` | 404 | Session ID doesn't exist |
| `SESSION_BUSY` | 409 | Session is currently streaming (or auto-compacting — contract 1.57.0) |
| `NEVER_STARTED` | 500 | Dispatched run produced no runtime activity inside the start window (contract 1.57.0) |
| `RUN_TRANSPORT_LOST` | 500 | Receipt terminal but the runtime never handed the dispatch chain back; response reflects the receipt (contract 1.57.0) |
| `SESSION_CREATE_FAILED` | 500 | Could not create session |
| `RUNTIME_UNAVAILABLE` | 503 | Requested runtime not installed |
| `RUNTIME_ERROR` | 500 | Runtime failed during execution |
| `PROMPT_INJECTION` | 400 | Prompt blocked by safety filter |
| `INVALID_REQUEST` | 400 | Missing required field |
| `METHOD_NOT_ALLOWED` | 405 | Wrong HTTP method |
| `INTERNAL_ERROR` | 500 | Unexpected server error |
| `RUN_NOT_FOUND` | 404 | Run receipt is unknown or retention-pruned |
| `IDEMPOTENCY_KEY_CONFLICT` | 409 | Key reused for a different request |
| `RETENTION_CLAIM_NOT_FOUND` | 404 | Named lease is absent or belongs to another session |
| `RETENTION_CLAIM_OWNER_MISMATCH` | 409 | Supplied cooperative owner does not match the lease |
| `RETENTION_RESIDENT_CAPACITY_EXHAUSTED` | 409 | Required resident claim could not be acquired; create is rolled back |
| `RETENTION_STORE_UNAVAILABLE` | 503 | Required lease persistence/renewal/release was not durable |
| `ADMISSION_CAPACITY_EXHAUSTED` | 429 / 503 | Prompt- or create-time admission refused: `429` for global/runtime turn budget, `503` for memory/PID/host/heap/event-loop-lag pressure or draining; respect `Retry-After`. Body `reason` is `"quarantined_debt"` (with `admissionReason`, `quarantinedRuns`, `quarantinedOldestAgeMs`) when quarantined leases tip it over (1.62.0) |
| `PROFILE_CAPACITY_EXHAUSTED` | 429 | A Claude SDK profile is at its `maxConcurrent` cap; refused before any run receipt. Body names `profileId`, `maxConcurrent`, `active`; respect `Retry-After`, read `claudeProfiles` in `GET /capacity` (1.61.0) |
| `PROVIDER_NOT_ALLOWED` | 403 | Pi provider is disabled for Internal API agent execution |
| `MODEL_NOT_APPLIED` | 422 | Explicit Pi model selector was refused or not applied; the session was not created (1.21.0). Use the exact `provider/model` selector. |

## Configuration

Environment variables (add to `.env`):

```bash
# Enable/disable the internal API (default: true)
INTERNAL_API_ENABLED=true

# Unix socket path (default: ~/.pi-web-ui/internal-api.sock)
INTERNAL_API_SOCKET_PATH=/home/user/.pi-web-ui/internal-api.sock

# Pre-set API key (auto-generated if empty — recommended to leave unset)
INTERNAL_API_KEY=

# Path for auto-generated token (default: ~/.pi-web-ui/internal-api-token)
INTERNAL_API_TOKEN_PATH=

# Directory for durable long-horizon watch ledgers (default: ~/.pi-web-ui/watches)
INTERNAL_API_WATCH_DIR=

# Directory for persisted run receipts (default: ~/.pi-web-ui/run-receipts)
INTERNAL_API_RUN_RECEIPTS_DIR=

# Session-scoped idempotency replay window (default 24h, milliseconds)
INTERNAL_API_RUN_IDEMPOTENCY_TTL_MS=86400000

# Start window for the never-started run watchdog (default 120000 ms; 0 disables;
# contract 1.57.0)
INTERNAL_API_RUN_START_WINDOW_MS=120000

# Post-terminal settle window bounding a synchronous dispatch's wait for its
# runtime after the receipt is terminal (default 10000 ms; contract 1.57.0)
INTERNAL_API_POST_TERMINAL_SETTLE_MS=10000

# Directory for durable Internal API retention-lease ledger (default: ~/.pi-web-ui/pins)
INTERNAL_API_PIN_DIR=

# Retention-lease lifetime: default 24h, hard max 7d (milliseconds)
INTERNAL_API_PIN_DEFAULT_TTL_MS=86400000
INTERNAL_API_PIN_MAX_TTL_MS=604800000

# How often expired API retention leases are swept (default 5 min, milliseconds)
INTERNAL_API_PIN_EXPIRY_INTERVAL_MS=300000

# Pi providers blocked for Internal API agent execution only (exact ids).
# Browser models, dictation/Drive Mode dictation, and TTS are unaffected.
# Default (unset/empty) blocks nothing; re-block with e.g. `openai,openrouter`.
INTERNAL_API_BLOCKED_PI_PROVIDERS=

# Total active-turn budget; default derives from available CPU parallelism
INTERNAL_API_ADMISSION_MAX_ACTIVE_TURNS=

# Slots withheld from Internal API turns for interactive Web UI work (default 1)
INTERNAL_API_ADMISSION_INTERACTIVE_RESERVE=1

# Minimum projected aggregate memory headroom in MiB (default 512)
INTERNAL_API_ADMISSION_MIN_HEADROOM_MB=512

# Conservative projected memory reservation per admitted turn in MiB (default 512)
INTERNAL_API_ADMISSION_RESERVED_MB_PER_TURN=512

# Conservative projected PID/task reservation per admitted turn (default 96).
# When pids.current + (active+1)*this >= pids.max, execution is refused
# (pid_pressure, 503). Empirical Pi turns measure 5-25 tasks.
INTERNAL_API_ADMISSION_RESERVED_PIDS_PER_TURN=96

# B2 V8 heap gate (contract 1.49.0): refuse P2/P3 and creates when projected
# heap >= this fraction of heap_size_limit (default 0.75); recover below the
# recovery fraction (default 0.65). Projection reserves this much per turn.
INTERNAL_API_ADMISSION_HEAP_PRESSURE_FRACTION=0.75
INTERNAL_API_ADMISSION_HEAP_RECOVERY_FRACTION=0.65
INTERNAL_API_ADMISSION_HEAP_RESERVED_MB_PER_TURN=64

# B2 sustained event-loop lag gate: N consecutive A2 readings with p99 at or
# above the threshold refuse P2/P3 and creates; recovery below the recovery
# mark (default half the threshold).
INTERNAL_API_ADMISSION_LAG_P99_MS=300
INTERNAL_API_ADMISSION_LAG_RECOVERY_MS=
INTERNAL_API_ADMISSION_LAG_SUSTAINED_READINGS=2

# Maximum Pi sessions kept resident in the MultiSessionManager (default 20)
PI_MAX_SESSIONS=20
```

The API key is auto-generated on first start and written to
`~/.pi-web-ui/internal-api-token` with `0600` permissions. Any application
that can read this file can use the API.

## Quick Reference Card

If you are building an orchestrator rather than a chat client, the usual
control flow is:

```text
capabilities/models
  -> create session(s)
  -> prompt
  -> events OR wait
  -> transcript
  -> transfer (optional)
  -> usage
  -> delete
```


```text
# Health (no auth)
GET /api/v1/health

# Capacity and models
GET /api/v1/capacity                      # current execution-admission snapshot
GET /api/v1/models                        # all runtimes
GET /api/v1/models?runtime=claude         # Claude only
GET /api/v1/models?runtime=antigravity    # Antigravity only

# Sessions
POST   /api/v1/sessions               # create (prefer required retention lease)
GET    /api/v1/sessions               # list all
GET    /api/v1/sessions/:id           # get one
GET    /api/v1/sessions/:id/info      # get one (rich, includes pinned + pinnedUntil)
DELETE /api/v1/sessions/:id           # delete

# Conversation
POST /api/v1/sessions/:id/prompt      # send prompt (detach:true → 202 fire-and-forget)
POST /api/v1/sessions/:id/abort       # abort running
POST /api/v1/sessions/:id/control     # model/thinking + acquire/renew/release retention

# Source-owned retention (persistent, time-bounded, independent of human UI pins)
# create retention:{mode:"durable"|"resident",ownerId,...} → retention.leaseId
# renew/release by exact lease id; default 24h, hard max 7d, restart-safe.

# Orchestration
GET  /api/v1/sessions/:id/events      # persistent SSE event stream
GET  /api/v1/sessions/:id/wait        # wait for status (idle/running)
GET  /api/v1/sessions/:id/transcript  # runtime-agnostic transcript
GET  /api/v1/sessions/:id/evidence    # compact one-call troubleshooting bundle
POST /api/v1/sessions/:id/transfer    # cross-session context transfer
POST /api/v1/sessions/batch           # batch-create child sessions
POST /api/v1/sessions/batch/prompt    # batch-dispatch prompts
POST /api/v1/sessions/usage           # aggregate token usage / cost

# Diagnostics (self-service scrubbed logs; authed like siblings)
GET  /api/v1/diagnostics                       # recent logs + errors + summary
GET  /api/v1/sessions/:id/diagnostics          # same, scoped to one session

# Event-type registry (machine-readable SSE taxonomy; authed like siblings)
GET  /api/v1/events/types                      # event kinds on the /events stream
GET  /api/v1/sessions/:id/approvals/pending   # pending-approval state

# Watch (long-horizon validation)
POST   /api/v1/sessions/:id/watch     # register durable watch + source-owned residency claim
GET    /api/v1/sessions/:id/watch     # poll fired conditions + ledger (?sinceIndex=N)
DELETE /api/v1/sessions/:id/watch     # tear down

# Verbosity levels (for /prompt)
answers  — final text only (non-streaming, default)
tasks    — status headlines + answer (streaming)
full     — every event (streaming, like web UI)
```

## FAQ

**Q: How do sessions appear in the web UI?**
A: Automatically. Sessions are stored in the unified session registry. Both
the API and the web UI read from the same registry.

**Q: Can I use a session created in the web UI from the API?**
A: Yes. Get the session ID from `GET /api/v1/sessions` and send prompts to it.

**Q: Does the API "steal" sessions from the web UI?**
A: No. Both clients share the same sessions. If you're chatting via the API
and open the web UI, you'll see the live conversation.

**Q: What happens if I abort from the API while the web UI is watching?**
A: Both see the abort. The session becomes idle.

**Q: Do I need to restart when models change?**
A: No. `/api/v1/models` always queries live. The response reflects the
current state after applying the Internal API provider policy. The browser model
picker uses its separate `/api/models` route and retains browser-allowed models.

**Q: Can I have two APIs sending prompts to the same session?**
A: No. A session can only process one prompt at a time. The second caller
will get a `409 SESSION_BUSY` error.

**Q: Should an orchestrator use `/history` or `/transcript`?**
A: Usually `/transcript`. It is the runtime-agnostic, easier-to-consume
surface for reading child results. Use `/history` when you specifically want
replay/event-like output closer to what the UI reconstructs.

**Q: Is `/events` equally reliable on all runtimes?**
A: No. It is the best live-monitoring path overall, but for **Claude
channel-backed** parallel child monitoring on the same host it can be less
reliable than on Pi, OpenCode, and Antigravity. In those cases prefer
`/wait` + `/transcript`.

**Q: Can the API tell me which child sessions belong to a parent session?**
A: Not yet. There is no parent/child metadata or `GET /sessions?parent=...`
filter today. Orchestrators must track those relationships themselves.
