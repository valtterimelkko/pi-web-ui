# Claude Provider Profiles

> Operator reference for the Claude provider profile system.
>
> If you want to understand how the three Claude backends relate to each other, read [`CLAUDE-BACKENDS.md`](./CLAUDE-BACKENDS.md) first.
> For the full env var table for production deployments, see [`../DEPLOYMENT.md`](../DEPLOYMENT.md).

## What profiles are

The provider profile system lets Pi Web UI run Claude sessions through different backends without touching `~/.claude/settings.json`.

Every profile runs on the **native Anthropic subscription**: Claude Code authenticates with its own login, and a profile cannot point the Claude runtime at a third-party endpoint. (The GLM/Z.ai profiles and their base-URL, token and model-alias plumbing were retired on 2026-11-28; GLM keeps running on the Pi runtime's `zai` provider.)

Each **profile** specifies:
- which backend to use (`sdk-subscription`, `cli-direct`, or `channel`)
- which launcher style (`native-env` or `command`)
- which model, skills, and permission mode to apply
- how many concurrent sessions the profile allows

Profiles live in a JSON file (default: `~/.pi-web-ui/claude-profiles.json`) and are Zod-validated at startup. The file holds no secrets and nothing in it is ever logged as a credential.

## Enable the system

Add these env vars to your `.env` or systemd unit:

```env
CLAUDE_PROFILES_ENABLED=true          # opt-in gate
CLAUDE_PROFILES_PATH=                 # default: ~/.pi-web-ui/claude-profiles.json
CLAUDE_DEFAULT_PROFILE=               # optional: profile id to use for all new Claude sessions
CLAUDE_SDK_ENABLED=true               # enable sdk-subscription backend (default: true when profiles enabled)
CLAUDE_DIRECT_PROFILES_ENABLED=true   # enable cli-direct profile support (default: true)
CLAUDE_BACKEND_DEFAULT=sdk            # sdk | direct | channel (default: direct)
```

After enabling, restart Pi Web UI. Profile-backed model entries appear in the new-session model picker as `profile:<id>`.

To roll back to legacy direct mode at any time:

```env
CLAUDE_PROFILES_ENABLED=false
CLAUDE_SDK_ENABLED=false
CLAUDE_BACKEND_DEFAULT=direct
```

## Profile config file format

```json
{
  "profiles": [
    { "id": "claude-sonnet-sdk", "label": "Claude Sonnet — SDK", ... }
  ],
  "defaultProfileId": "claude-sonnet-sdk"
}
```

`defaultProfileId` is optional and is overridden by `CLAUDE_DEFAULT_PROFILE` in the env. The shipped configuration defaults to `claude-sonnet-sdk-subscription`.

A file that fails validation (an unknown auth mode, a bad backend, …) is refused on every lookup rather than partially served, so a broken profile file never silently relabels a session. When you change the schema's accepted fields, swap the profile file before deploying the build that enforces the change.

## Full field reference

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `id` | string | yes | — | Unique profile identifier. Appears in the model picker as `profile:<id>`. |
| `label` | string | yes | — | Display name shown in the model picker UI. |
| `backend` | `sdk-subscription` \| `cli-direct` \| `channel` | yes | — | Which Claude backend drives this profile. |
| `launcherType` | `native-env` \| `command` | yes | — | How the Claude binary is launched. `native-env` uses the subscription environment; `command` calls a wrapper executable. |
| `command` | string | no | — | Absolute path to a wrapper executable. Required when `launcherType: 'command'`. |
| `authMode` | `subscription` \| `wrapper` | no | — | Auth semantics hint. Informational; not mechanically enforced. |
| `model` | string | yes | — | Model name or Claude alias (e.g. `sonnet`, `opus`). |
| `modelMode` | `claude-alias` \| `pass-through` | no | `claude-alias` | How the `model` field is interpreted by the SDK. |
| `settingSources` | array of `user` \| `project` \| `local` | no | `["user","project"]` | Which Claude settings source levels to load for this profile. |
| `skills` | `"all"` \| string[] | no | — | Skills to enable. `"all"` enables every available skill. Empty array disables all. |
| `permissionMode` | string | no | `dontAsk` | Tool permission mode passed to the Claude SDK or subprocess. |
| `allowedTools` | string[] | no | — | Explicit tool allowlist. |
| `disallowedTools` | string[] | no | — | Explicit tool denylist. |
| `maxConcurrent` | integer ≥ 1 | no | `8` | Maximum simultaneous sessions allowed for this profile. |
| `enabled` | boolean | no | `true` | Set `false` to disable a profile without removing it from the file. |
| `notes` | string | no | — | Free-text notes. Not used at runtime. |

There is deliberately no field for a provider endpoint, an auth token, model aliases or extra environment variables: a profile cannot route Claude Code anywhere but the native subscription.

## Examples

### Native Anthropic subscription via SDK backend

Uses the existing Claude Code subscription. No extra token needed.

```json
{
  "id": "claude-sonnet-sdk",
  "label": "Claude Sonnet — SDK",
  "backend": "sdk-subscription",
  "launcherType": "native-env",
  "model": "sonnet",
  "permissionMode": "dontAsk",
  "maxConcurrent": 2
}
```

#### Reasoning effort

Reasoning effort is **not** a profile field — it is per-session and follows the
**Thinking Level** in Settings. Pi Web UI maps the Web UI thinking level to a
Claude-native effort level and applies it to every backend:

| Thinking Level | Claude effort | SDK | CLI direct | Channel |
|---|---|---|---|---|
| off / minimal / low | `low` | `options.effort` | `--effort low` | `/effort low` |
| medium | `medium` | `options.effort` | `--effort medium` | `/effort medium` |
| high | `high` | `options.effort` | `--effort high` | `/effort high` |
| xhigh | `xhigh` | `options.effort` | `--effort xhigh` | `/effort` (clamped) |

Changing the Thinking Level mid-session takes effect on the next prompt.

### Direct CLI backend

Uses `claude -p` subprocess dispatch with the profile's SDK options instead of the SDK. Useful as a fallback or for tooling that behaves differently under the SDK path.

```json
{
  "id": "claude-sonnet-cli-direct",
  "label": "Claude Sonnet — CLI direct",
  "backend": "cli-direct",
  "launcherType": "native-env",
  "authMode": "subscription",
  "model": "sonnet",
  "permissionMode": "dontAsk"
}
```

### Command wrapper launcher

Delegates to a wrapper script that prepares its own env before calling Claude.

```json
{
  "id": "my-wrapper-profile",
  "label": "Claude via wrapper",
  "backend": "cli-direct",
  "launcherType": "command",
  "command": "/usr/local/bin/my-claude-wrapper",
  "model": "sonnet",
  "permissionMode": "dontAsk"
}
```

## How authentication works

- **Profiles carry no credentials.** Claude Code authenticates with its own subscription login (`claude auth login`, or `/login` inside a session). If that login expires, the session surfaces a `CLAUDE_AUTH_EXPIRED` error with that remediation.
- **Never put token values in the profile JSON.** The profile file is configuration, not a credentials store. It may appear in logs, debug output, or agent tool reads — and no profile field would use them.

## Safety invariants

These are enforced in code and verified by the profile validation runner:

- **`ANTHROPIC_API_KEY` is always stripped** from the subprocess environment for all profile-backed sessions. This prevents accidental pay-per-use charges. When you see `apiKeySource: "none"` in session info, that is correct and expected.
- **`ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_BASE_URL` are always stripped too**, even when the server process inherited them: a profile-backed session talks only to the native Anthropic subscription.
- **A profile cannot inject environment variables.** There is no `env` block, so nothing in the profile file can smuggle an endpoint or a credential past the two rules above.
- **Token values are never logged.** The `redactSecrets` helper replaces them with `<redacted>` in all server log lines, even at debug verbosity.
- **`apiKeySource=none` is asserted** by the live validation runner for every profile-backed session.

## How profiles appear in the UI

When `CLAUDE_PROFILES_ENABLED=true`, profiles are selectable in two places:

- **Browser UI** — In the New Session modal, choose the **Claude Direct** session type. A **structured selector** then appears with two axes:
  - **Backend** — SDK / CLI direct / Channel (in priority order). Only the backends that have a matching profile are shown.
  - **Model** — Sonnet / Opus / Haiku / Fable, as offered by the selected backend's profiles.

  The selection is resolved to the matching `profile:<id>` and sent as the session's `model`; the server resolves the backend at creation time. For the structured selector to offer a combination, a profile for it must exist in `claude-profiles.json` (see the matrix below).
- **Internal API** — `GET /api/v1/models` returns profile-backed entries with `profile:<id>` IDs plus `backend` and `claudeModel` fields, all under `provider: "anthropic"`; create a session with `model: "profile:<id>"` (or an explicit `profileId`).

Selecting a profile creates a session bound to it. Profile binding persists across follow-up turns in the same session. To use a different profile, create a new session.

### Base-alias routing

A bare model alias (`sonnet`/`opus`/`haiku`/`fable`, with no `profile:` prefix) resolves to the Claude **SDK** profile for that model — never the configured default profile. This keeps a bare "Claude Sonnet" selection on the SDK backend even when the default profile is, say, a CLI-direct or channel profile. The `defaultProfileId` / `CLAUDE_DEFAULT_PROFILE` setting only applies to sessions created with no model at all (e.g. session transfer).

### Recommended profile matrix

For the structured selector to expose the full grid, define one profile per combination.

The IDs below are **illustrative examples**, not fixed built-ins. Your actual IDs can differ as long as you use them consistently in:
- `claude-profiles.json`
- validation commands
- any automation client that selects `model: "profile:<id>"` or `profileId`


| Backend | Models | Example ids |
|---|---|---|
| SDK | sonnet/opus/haiku | `claude-sonnet-sdk-subscription`, `claude-opus-sdk-subscription`, `claude-haiku-sdk-subscription` |
| CLI direct | sonnet/opus/haiku | `claude-{sonnet,opus,haiku}-cli-direct` |
| Channel | sonnet/opus/haiku | `claude-{sonnet,opus,haiku}-channel` |
| SDK (Fable) | fable (resolves to the CLI's newest Fable; 5.2 at time of writing) | `claude-fable-sdk-subscription` |

Channel profiles require `CLAUDE_CHANNEL_ENABLED=true`.

A ready-to-copy config with all of the above is committed at [`claude-profiles.example.json`](./claude-profiles.example.json). Copy it to `~/.pi-web-ui/claude-profiles.json`; its default profile is `claude-sonnet-sdk-subscription`.

## Validating a profile setup

Use the dedicated profile validation runner against a disposable validation server so you never touch the production registry:

```bash
# 1. Boot a throwaway validation server with profiles enabled
VAL_DIR=$(mktemp -d)
cp ~/.pi-web-ui/claude-profiles.json "$VAL_DIR/claude-profiles.json"

CLAUDE_PROFILES_ENABLED=true \
CLAUDE_SDK_ENABLED=true \
CLAUDE_PROFILES_PATH="$VAL_DIR/claude-profiles.json" \
npm run validate:server -- --dir "$VAL_DIR" --port 0

# 2. Run the profile scenarios (in another terminal or background)
npm run validate:claude-profiles -- \
  --socket "$VAL_DIR/internal-api.sock" \
  --token-path "$VAL_DIR/internal-api-token" \
  --native-profile "claude-sonnet-sdk-subscription" \
  --direct-profile "claude-sonnet-cli-direct"
```

The disposable server isolates `CLAUDE_CONFIG_DIR`, so a native Claude turn needs a Claude Code login inside that validation config dir; without one the Claude scenarios fail with an auth error (see [`LIVE-VALIDATION.md`](./LIVE-VALIDATION.md)). Profiles carry no credentials, so there is nothing to import from the service's `EnvironmentFile`.

This validates:
- SDK native Claude subscription returns the correct Claude model identity
- Direct CLI profile runs on the same subscription
- Tool calls are visible (`tool_execution_start` / `tool_execution_end`)
- Skills are available and usable
- Follow-up turns work with profile persistence across turns
- `apiKeySource=none` on every profile-backed session

Run a subset by number:

```bash
npm run validate:claude-profiles -- \
  --socket <sock> --token-path <token> \
  --native-profile claude-sonnet-sdk-subscription \
  --only 2,3
```

## Failure modes and diagnosis

### Profile does not appear in the model picker

- Confirm `CLAUDE_PROFILES_ENABLED=true` is set in the **running** server environment
- Check startup logs for Zod validation errors: `journalctl -u pi-web-ui | grep -i "profile"`
- Confirm the profile has `"enabled": true` (or omit the field; it defaults to `true`)
- Confirm `CLAUDE_PROFILES_PATH` points to the correct file and the file is readable

### Session creation fails immediately

- Check startup logs for `Invalid profile config` — a refused file (for example one still carrying a retired GLM profile) serves no profiles until it is fixed
- Verify the Claude Code login on the server: `claude auth login`

### Wrong model identity at runtime

- Use the `sdk-model-identity` checks in the validation runner to assert model identity mechanically

### Profile loads but sessions hang or produce no events

- Verify the SDK backend is active: check journal for `ClaudeSdkService` log lines
- Check `CLAUDE_SDK_ENABLED=true` if backend is `sdk-subscription`
- Run the `smoke` and `tool-visibility` scenarios from the validation runner to confirm end-to-end connectivity

## Related docs

- [`CLAUDE-BACKENDS.md`](./CLAUDE-BACKENDS.md) — backend mode architecture (SDK, direct, channel), env vars, and live validation commands
- [`../DEPLOYMENT.md`](../DEPLOYMENT.md) — full production env var table
- [`LIVE-VALIDATION.md`](./LIVE-VALIDATION.md) — validation runner guide
- [`TROUBLESHOOTING.md`](./TROUBLESHOOTING.md) — diagnosing Claude runtime failures
- [`SHARP-EDGES.md`](./SHARP-EDGES.md) — SDK backend sharp edges
