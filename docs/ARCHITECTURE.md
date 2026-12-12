# Pi Web UI Architecture

> Canonical architecture reference for Pi Web UI. Read [`README.md`](../README.md) first for the quick overview; use this document for structure, boundaries, and runtime-specific responsibilities.

## Reader note

This doc is intentionally technical. It is public-facing, but it is most useful once you already know what Pi Web UI is and why the repo has multiple runtime paths.

If you are still deciding whether to adopt the project, read these first:
- [`../README.md`](../README.md)
- [`./RUNTIME-OVERVIEW.md`](./RUNTIME-OVERVIEW.md)
- [`./PROJECT-STORY.md`](./PROJECT-STORY.md)

## Overview

Pi Web UI is a single browser application that presents a unified chat/session UI over **five runtime paths** (with Command Code separately feature-gated):

1. **Pi Coding Agent** (via the SDK path)
2. **Claude Code** (profile-driven SDK backend, direct CLI fallback, or channel-backed backend)
3. **OpenCode**
4. **Antigravity** (`agy` / Google Gemini)
5. **Command Code** (`cmd -p`, one direct subprocess per session)

The architectural theme of the repo is:
- keep the **frontend mostly runtime-agnostic**
- keep **runtime-specific complexity on the server**
- unify everything through a **common session registry** and a **common event language**

## High-level System Diagram

```text
React + Zustand frontend
  ├─ sessionStore / UI state
  ├─ runtime selection UI
  └─ WebSocket + REST clients
        │
        ▼
Express server
  ├─ auth / CSRF / rate limiting / prompt-injection checks
  ├─ REST routes
  ├─ Internal API (Unix socket + token-auth local automation boundary)
  ├─ WebSocket connection router
  ├─ session registry
  ├─ notification layer (cross-runtime observers + durable outbox + Telegram channel)
  ├─ Pi Coding Agent service + worker/session lifecycle
  ├─ Claude service + (SDK/profile backend, direct CLI backend, or channel-backed PTY/plugin backend)
  ├─ OpenCode service + process manager/client/SSE adapter
  ├─ Antigravity service + persistent stream-json `agy` process adapter
  └─ Command Code service + denylist catalogue discovery, private journal, and subprocess adapter
```

## Major Layers

### Frontend

Key frontend responsibilities:
- render the unified session list
- create sessions for the selected runtime
- display message/tool history and streaming updates
- surface runtime availability (`claude_available`, `opencode_available`, `antigravity_available`, `commandcode_available`)
- expose structured runtime selectors where needed, such as the Claude provider → backend → model selector when profiles are enabled
- handle extension/approval UI requests

Important files:
- `client/src/store/sessionStore.ts`
- `client/src/hooks/useWebSocket.ts`
- `client/src/components/Session/NewSessionModal.tsx`
- `client/src/components/Sidebar/SessionItem.tsx`

### Backend

Key backend responsibilities:
- authenticate the browser session
- enforce CSRF, origin, rate-limit, and prompt-injection protections
- route user actions to the correct runtime path
- translate runtime-specific events into frontend-compatible events
- persist runtime-neutral metadata in a unified registry
- run cross-runtime observer-style subsystems such as per-session notifications without pushing runtime-specific logic into the frontend

Important files:
- `server/src/websocket/connection.ts`
- `server/src/websocket/protocol.ts`
- `server/src/internal-api/*`
- `server/src/notifications/*`
- `server/src/session-registry.ts`
- `server/src/routes/*`

## Runtime Paths

### 1. Pi Coding Agent path

**What it is**
- the native Pi Coding Agent path
- supports Pi extensions, Pi session semantics, and worker lifecycle management

**Main modules**
- `server/src/pi/pi-service.ts`
- `server/src/pi/multi-session-manager.ts`
- `server/src/pi/event-forwarder.ts`
- `server/src/workers/worker-pool.ts`
- `server/src/workers/session-rpc-client.ts`

**Persistence**
- primary session storage: `~/.pi/agent/sessions/`

**Operational model**
- session lifecycle is actively managed by the app
- worker isolation, idle cleanup, stale-stream handling, and pinning are important here

**Global extension loading (B1.2b)**

Every Pi session is created with its own `DefaultResourceLoader`. The SDK's
extension **module cache is single-slot and cwd-keyed** — it is cleared whenever
the cwd differs, so a session opened in a different cwd re-imports (~780 KB of
TypeScript across the global extensions) with jiti `moduleCache: false`. On
production that was a 0.3–1.7 s synchronous block per open, and it was the
dominant cause of the A2 event-loop lag spikes (300–919 ms with 0–3 active API
turns; see [`plans/execution-reports/orchestration-scaling/B1.2.md`](./plans/execution-reports/orchestration-scaling/B1.2.md)).

`server/src/pi/extension-factory-cache.ts` keeps one imported factory per
**global** extension path (`<agentDir>/extensions`) for the process, invalidating
it when the entry file or anything in its directory changes. Each session's
loader receives the cached factories through the SDK's **public**
`extensionFactories` option, with `noExtensions` + `additionalExtensionPaths`
carrying every other discovered extension so the loader's own path, order and
error reporting stay intact; `extensionsOverride` restores the real paths and
order the discovered set would have produced. The loader still calls
`initializeExtension` per load, so every session keeps its own `Extension`
objects and its own extension runtime. Factories are imported with jiti and the
SDK's own module aliasing by `server/src/pi/sdk-extension-importer.ts` — no
patch, no files inside `node_modules` are ever modified, and the package
`exports` map is the only boundary used.

**Graceful degradation.** Any failure in the factory pipeline (SDK version
not exactly the validated `1.10.0`, an unresolvable alias target, a jiti
import failure, the override hitting frozen or changed result objects, a parity
self-check mismatch) degrades that session to the plain uncached SDK loader —
sessions keep working, they just open slowly. Each degradation is counted in
`getExtensionLoaderTelemetry()` and logged as a rate-limited warning; importer
failures are additionally aggregated per scan into one rate-limited warning
listing the failed paths. The tests
pin the validated SDK version loudly (they fail on an SDK bump until the alias
map and override are re-validated).

**Reload behaviour (correction 02).** Each open session's loader holds its own
`path → factory` snapshot; the session's `/reload` refreshes exactly that
snapshot — atomically, only with successful imports — and never another
session's. Code changes to cached extensions are therefore picked up by the
reloading session's `/reload`; a failed re-import surfaces as that extension's
load error with its real path (matching the uncached path) instead of silently
running stale code; a removed extension or an over-budget scan leaves the open
session's snapshot intact (the session keeps working with what it loaded).
Newly added or removed extension **files** reach an already-open session only
at its next open, because the loader's `additionalExtensionPaths` are fixed at
construction by the public API; a fresh enumeration happens on every session
open.

Project-local (`<cwd>/.pi/extensions`), configured and package extensions are
**not** cached: they keep loading per real cwd, as do skills, prompt templates,
themes and project context.

### 2. Claude Code path

**What it is**
- a Claude Code integration with **three backend implementations**
- all backends share the same UI/runtime family (`sdkType: 'claude'`) and Pi-owned replay store
- backend selection is controlled by env vars and profile config; the frontend is runtime-family neutral throughout

**Backend A: SDK backend (preferred when profiles are enabled)**
- built around `@anthropic-ai/claude-agent-sdk` `query()` with profile-resolved env
- provides `canUseTool` permission callbacks, `AbortController` cancellation, and structured SDK messages
- selected when `CLAUDE_PROFILES_ENABLED=true` and the session profile has `backend: 'sdk-subscription'`
- modules:
  - `server/src/claude/claude-service.ts`
  - `server/src/claude/claude-sdk-service.ts`
  - `server/src/claude/claude-sdk-event-adapter.ts`
  - `server/src/claude/claude-profiles.ts`

**Backend B: legacy direct path**
- built around `claude -p`; now profile-aware
- modules:
  - `server/src/claude/claude-service.ts`
  - `server/src/claude/claude-process-pool.ts`
  - `server/src/claude/claude-event-normalizer.ts`
  - `server/src/claude/claude-history-replay.ts`
  - `server/src/claude/claude-session-store.ts`
  - `server/src/claude/claude-session-subscribers.ts`

**Backend C: channel-backed path**
- built around Claude Code launched under PTY supervision with the local channel plugin bridge
- modules:
  - `server/src/claude/claude-service.ts`
  - `server/src/claude/claude-channel-service.ts`
  - `server/src/claude/claude-channel-process-manager.ts`
  - `server/src/claude/claude-channel-hooks-config.ts`
  - `server/src/claude/claude-channel-ws-client.ts`
  - `server/src/claude/claude-channel-event-adapter.ts`
  - `pi-claude-channel/server.ts`

**Persistence**
- Pi-owned Claude replay store: `~/.pi-web-ui/claude-sessions/`
- Claude native session state: `~/.claude/projects/`

**Operational model**
- SDK backend: preferred for provider profiles; structured messages, clean abort, `canUseTool` callbacks
- legacy direct mode: subprocess-per-turn, now profile-aware but still workaround-heavy
- channel-backed mode: richer tool and hook visibility, but depends on PTY supervision and plugin event bridging
- all three share the same sidebar/session UX via registry integration

For the provider profile system that controls which backend and provider a session uses, see [`CLAUDE-PROVIDER-PROFILES.md`](./CLAUDE-PROVIDER-PROFILES.md) and [`CLAUDE-BACKENDS.md`](./CLAUDE-BACKENDS.md).

### 3. OpenCode path

**What it is**
- an OpenCode-backed runtime path built around `opencode serve`
- used especially for supported OpenCode/Z.AI GLM workflows

**Main modules**
- `server/src/opencode/opencode-service.ts`
- `server/src/opencode/opencode-process-manager.ts`
- `server/src/opencode/opencode-client.ts`
- `server/src/opencode/opencode-event-adapter.ts`
- `server/src/opencode/opencode-history-replay.ts`
- `server/src/opencode/opencode-session-subscribers.ts`

**Persistence**
- OpenCode is the runtime source of truth
- Pi Web UI stores registry metadata, runtime mapping, and replay transforms

**Operational model**
- long-lived OpenCode backend process
- HTTP + SSE integration
- permission requests are bridged into existing extension approval UI

### 4. Antigravity path

**What it is**
- a Google Gemini path built around the local `agy` CLI
- exposed in the UI as `sdkType: 'antigravity'`

**Main modules**
- `server/src/antigravity/antigravity-service.ts`
- `server/src/antigravity/antigravity-session-store.ts`
- `server/src/antigravity/antigravity-history-replay.ts`
- `server/src/antigravity/antigravity-session-subscribers.ts`

**Persistence**
- Pi-owned Antigravity turn log: `~/.pi-web-ui/antigravity-sessions/`
- agy-owned conversation state: `~/.gemini/antigravity-cli/conversations/`

**Operational model**
- subprocess-per-turn `agy -p` execution
- no native streaming/tool-visibility surface today
- replay rebuilt from Pi-owned turn logs
- conversation continuity depends on the stored Antigravity conversation UUID matching agy's `.db` file

## Unified Session Registry

The unifying layer across all runtimes is:
- `server/src/session-registry.ts`
- `~/.pi-web-ui/session-registry.json`

The command centre (Wheelhouse) at `/root/command-centre` reads this registry file and `~/.pi/agent/web-ui-prefs.json`
directly, without the API, so their shapes are a cross-repo contract: a renamed field or a new registry version breaks it
before it breaks anything else here. Read `/root/command-centre/docs/DEPENDENCIES.md` before changing either file.

Registry entries let the UI treat sessions consistently while preserving runtime-specific metadata such as:
- `sdkType`
- cwd
- model hints
- created / last activity
- Claude session IDs
- Claude profile IDs / Claude backend mode when applicable
- OpenCode session IDs
- Antigravity conversation IDs
- Command Code native session IDs

For Claude specifically, the registry still uses `sdkType: 'claude'` even though the backend may be SDK, direct CLI, or channel-backed. That distinction is operational, not a separate frontend runtime family.

### Identifier and persistence boundaries

The canonical registry `entry.id` is the safest cross-runtime correlation key,
but runtime-native identifiers remain useful evidence: Pi paths/basenames, Claude
native session ids, OpenCode session ids, and Antigravity conversation ids. The
`debug:where` helper resolves these forms to one registry entry before an agent
opens runtime-owned files or journals; it is intentionally preferable to a
root/home-wide grep.

Persistence is deliberately split by runtime and concern:

- the registry stores cross-runtime metadata and mappings;
- each runtime owns its native transcript/continuity source, with Pi-owned replay
  projections where the UI needs them;
- run receipts, watch ledgers, source-owned retention leases/expiry, notification outbox, and preferences
  are separate local ledgers with their own retention/restart semantics;
- diagnostics rings/counters and runtime-health failures are process-local and
  reset on restart, so they are evidence for the current process window rather
  than an audit database.

## WebSocket Routing Model

`server/src/websocket/connection.ts` is the main runtime-aware router.

It is responsible for:
- auth handshake completion
- runtime availability announcements
- creating sessions by runtime
- switching sessions and replaying history
- routing prompts / aborts / model changes / pin operations
- broadcasting live events and session status updates to all subscribers

A useful mental model:

```text
client action
  -> websocket connection handler
    -> runtime-specific service
      -> normalized event(s)
        -> session_event / session_status / extension_ui_request
          -> sessionStore
```

## Frontend State Model

The frontend is intentionally mostly runtime-neutral.

### Main store
- `client/src/store/sessionStore.ts`

It handles:
- sessions and session metadata
- current session selection
- streaming state
- pinned / archived state
- runtime availability flags
- incoming session events and history replay

### Why this matters
Runtime-specific complexity stays on the server because the UI should not have to know whether a tool card came from:
- Pi Coding Agent event forwarding
- Claude NDJSON normalization
- OpenCode SSE adaptation

## Internal API and Live Validation

In addition to browser-facing REST + WebSocket surfaces, Pi Web UI also exposes
an Internal API over a Unix domain socket for local automation. That API:

- reuses the same runtime services as the browser app
- is authenticated with a bearer token stored on disk
- can select Claude provider profiles through `profile:<id>` model entries or explicit `profileId`
- provides runtime-neutral transcripts plus a screen-oriented projection for low-noise operator readback
- provides durable `runId` receipts/idempotency for accepted prompt dispatches
- separates source-owned durable/resident retention from human UI/watch claims
- admits active turns through process-local global/runtime limits and projected aggregate memory headroom exposed at `/capacity`
- keeps diagnostics, admission counters, and rings explicitly process-local
- powers browserless live validation via `scripts/live-validate.ts`, profile validation via `scripts/validate-claude-profiles.ts`, and wire-level validation via `scripts/validation-logging-proxy.ts`

The Internal API is a trusted same-host multi-client boundary, not tenant
isolation: possession of the shared bearer token grants session inspection and
control. Detached answer-mode prompts are the disconnect-safe job primitive;
`tasks`/`full` are live supervision streams. Durable watch ledgers preserve
past firings across a server restart, and a reloaded `active` watch is
**rehydrated** — conditions re-resolved, broker re-subscribed, pins re-acquired
— so it keeps observing; only a watch whose conditions can no longer be resolved
demotes to `detached`. Re-registration is optional for a rehydrated watch and
creates a replacement when used (see `INTERNAL-API.md`).

Canonical docs:
- [`./INTERNAL-API.md`](./INTERNAL-API.md)
- [`./INTERNAL-API-CONTRACT.md`](./INTERNAL-API-CONTRACT.md)
- [`./INTERNAL-API-ORCHESTRATION.md`](./INTERNAL-API-ORCHESTRATION.md)
- [`./OBSERVABILITY.md`](./OBSERVABILITY.md)
- [`./LIVE-VALIDATION.md`](./LIVE-VALIDATION.md)

### Cross-repo strategic dependency with Agent OS

Agent OS is a separate durable scheduler/conductor, but its useful throughput and
runtime recovery depend on this control plane's truthful admission, receipts,
cessation/lifecycle and resource boundaries. Conversely, representative Agent OS
workload/product proof needs naturally arising work after the conductor is
reliable enough; deterministic Pi Web UI platform fixture validation can proceed
independently, but fixture success alone cannot supply that product evidence.
Ordinary long-running browser sessions remain a separate required workload
because not all historical pressure was proven to originate in Agent OS.

Before strategic changes to dispatch capacity, session retention, long-horizon
supervision, worker isolation or production rollout, read the current sibling
truth at `/root/agent-os/docs/CURRENT-STATE.md` and
`/root/agent-os/docs/ARCHITECTURE-BOUNDARIES.md`, then follow the canonical
roadmap/status links from those files. On this side, use
[`PROCESS-ISOLATION-DESIGN.md`](./PROCESS-ISOLATION-DESIGN.md) and the
[resource scaling plan](./plans/PI-WEB-UI-RESOURCE-SCALING-AND-LIFECYCLE-HARDENING-PLAN.md),
whose Phases 8–9 are **paused as of 2026-08-20** while Phases 0–7 remain complete
and in service — see its "Programme pause" section for the accepted residual
risk and the resumption trigger.
Do not duplicate current Agent OS step status here: cross-repo readiness must be
resolved from each repository at decision time, and neither repository may treat
the other's plan or fixture as proof of current readiness.

## Security Architecture

Important server-side protections sit in front of all runtime routing:
- cookie auth
- CSRF validation
- origin validation
- rate limiting
- prompt-injection detection
- token-authenticated Internal API over a local Unix socket

See [`../SECURITY.md`](../SECURITY.md) for the canonical security view.

## Session Switching and Replay

### Pi Coding Agent
- replay comes from Pi session data and Pi-aware service logic

### Claude Code
- replay is reconstructed from Pi-owned Claude JSONL session data
- the active backend may also consult Claude's native JSONL session files for resume/follow-up state and context usage

### OpenCode
- replay is reconstructed from OpenCode message APIs and adapted into the common event model

### Antigravity
- replay is reconstructed from Pi-owned Antigravity JSONL turn logs and registry conversation metadata
- live prompts run via `agy -p` and are emitted to the frontend as normalized message lifecycle events

### Command Code
- eligible models are what the CLI advertises minus a maintained GOAT premium exclusion list (denylist, fails open); per-model effort selectors come from a committed table regenerated by `npm run commandcode:refresh-models`
- one direct `cmd` subprocess per session with ordinary host networking, a single `COMMAND_CODE_ENABLED` gate, CWD validated against `COMMAND_CODE_ALLOWED_CWD_ROOTS`, and a private per-session native home
- private normalized journals are the replay source; stderr, credentials, and native paths remain private
- Command Code is intentionally excluded from MCP and disposable `--runtime all` validation

This is one of the most important architectural themes in the repo: **the UI sees a common replay model even though the backing data sources are different.**

## Availability and Health Reporting

REST and WebSocket surfaces expose runtime availability:
- `claude_available`
- `opencode_available`
- `antigravity_available`
- `commandcode_available` (single enable gate)
- `/api/health/ready`
- `/api/models?sdkType=opencode`
- `/api/models?sdkType=antigravity`
- Internal API `/api/v1/health.runtimeHealth` for bounded per-runtime checks
- Internal API `/api/v1/capabilities` for feature/runtime gates

The legacy browser availability fields remain deliberately simple; local
orchestrators should use `runtimeHealth` and `capabilities` rather than infer a
specific backend's health from the top-level status alone. This allows the UI
to degrade gracefully when optional runtimes are not installed.

## Testing Architecture

Important test layers:
- `server/tests/unit/` — server modules and runtime adapters
- `server/tests/integration/` — cross-module server integration
- `tests/e2e/` — browser-level behaviour across runtimes
- `docs/LIVE-VALIDATION.md` / `scripts/live-validate.ts` — browserless runtime validation over the Internal API

Notable coverage areas include:
- Claude event normalization and replay
- OpenCode client/service/event conversion
- WebSocket routing for all runtimes
- session creation and switching E2E flows

See [`../tests/README.md`](../tests/README.md).

## Related Docs

- [`../README.md`](../README.md)
- [`./PROTOCOL.md`](./PROTOCOL.md)
- [`./TROUBLESHOOTING.md`](./TROUBLESHOOTING.md)
- [`./CLAUDE-BACKENDS.md`](./CLAUDE-BACKENDS.md)
- [`./PROCESS-ISOLATION-DESIGN.md`](./PROCESS-ISOLATION-DESIGN.md)
- [`./OPENCODE-DIRECT-INTEGRATION.md`](./OPENCODE-DIRECT-INTEGRATION.md)
- [`../SECURITY.md`](../SECURITY.md)
- [`../DEPLOYMENT.md`](../DEPLOYMENT.md)
