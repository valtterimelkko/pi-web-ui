/**
 * Claude Provider Profiles
 *
 * A profile captures everything Pi Web UI needs to launch a Claude-family
 * session through a specific backend (SDK, direct CLI, or channel).
 *
 * Every profile runs on the native Anthropic subscription: Claude Code
 * authenticates with its own login, and a profile can no longer point the
 * Claude runtime at a third-party Anthropic-compatible endpoint. (The GLM/Z.ai
 * profiles and their base-URL, bearer-token and model-alias plumbing were
 * retired on 2026-11-28; GLM keeps running on the Pi runtime's `zai` provider.)
 *
 * Profiles live in a JSON file (default ~/.pi-web-ui/claude-profiles.json)
 * and are validated with Zod before use.  The file holds no secrets and
 * nothing in it is ever logged as a credential.
 */

import { z } from 'zod';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { homedir } from 'node:os';

// ─── Schema types ────────────────────────────────────────────────────────────

export const CLAUDE_BACKENDS = ['sdk-subscription', 'cli-direct', 'channel'] as const;
export type ClaudeBackend = (typeof CLAUDE_BACKENDS)[number];

export const CLAUDE_LAUNCHER_TYPES = ['command', 'native-env'] as const;
export type ClaudeLauncherType = (typeof CLAUDE_LAUNCHER_TYPES)[number];

export const CLAUDE_MODEL_MODES = ['claude-alias', 'pass-through'] as const;
export type ClaudeModelMode = (typeof CLAUDE_MODEL_MODES)[number];

/** `subscription` is the native Claude Code login; `wrapper` defers to a command launcher. */
export const CLAUDE_AUTH_MODES = ['subscription', 'wrapper'] as const;
export type ClaudeAuthMode = (typeof CLAUDE_AUTH_MODES)[number];

/** Default per-profile concurrent-turn cap (contract 1.61.0: raised from 2). */
export const DEFAULT_PROFILE_MAX_CONCURRENT = 8;

export const ClaudeProfileSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  backend: z.enum(CLAUDE_BACKENDS),
  launcherType: z.enum(CLAUDE_LAUNCHER_TYPES),
  command: z.string().optional(),
  authMode: z.enum(CLAUDE_AUTH_MODES).optional(),
  model: z.string().min(1),
  modelMode: z.enum(CLAUDE_MODEL_MODES).default('claude-alias'),
  settingSources: z
    .array(z.enum(['user', 'project', 'local']))
    .default(['user', 'project']),
  skills: z.union([z.literal('all'), z.array(z.string()), z.array(z.never())]).optional(),
  permissionMode: z.string().default('dontAsk'),
  allowedTools: z.array(z.string()).optional(),
  disallowedTools: z.array(z.string()).optional(),
  maxConcurrent: z.number().int().positive().default(DEFAULT_PROFILE_MAX_CONCURRENT),
  enabled: z.boolean().default(true),
  notes: z.string().optional(),
});

export type ClaudeProfile = z.infer<typeof ClaudeProfileSchema>;

/** Read-only view of a profile's concurrency cap and current use. */
export interface ClaudeProfileCapacity {
  profileId: string;
  maxConcurrent: number;
  active: number;
}

export const ClaudeProfilesFileSchema = z.object({
  profiles: z.array(ClaudeProfileSchema),
  defaultProfileId: z.string().optional(),
});

export type ClaudeProfilesFile = z.infer<typeof ClaudeProfilesFileSchema>;

// ─── Resolved launch ─────────────────────────────────────────────────────────

/**
 * The fully-resolved launch configuration for a Claude session.
 * Produced by {@link resolveProfile} from a {@link ClaudeProfile}.
 */
export interface ResolvedClaudeLaunch {
  /** Executable to spawn (for cli-direct) or pass to SDK pathToClaudeCodeExecutable. */
  executable: string;
  /** Complete env for the subprocess (pay-per-use and endpoint overrides stripped). */
  env: NodeJS.ProcessEnv;
  /** Resolved model string to pass to --model or SDK options.model. */
  model: string;
  modelMode: ClaudeModelMode;
  backend: ClaudeBackend;
  /** SDK-specific options (settingSources, skills, permissionMode, allowedTools). */
  sdkOptions: {
    settingSources: Array<'user' | 'project' | 'local'>;
    skills: 'all' | string[];
    permissionMode: string;
    allowedTools?: string[];
    disallowedTools?: string[];
  };
  /** Extra CLI args for direct mode (e.g. ['--model', model]). */
  cliArgsBase: string[];
  /** Provider id for registry metadata: `anthropic`, or `wrapper` for a command launcher. */
  providerId: string;
}

// ─── Errors ──────────────────────────────────────────────────────────────────

export class ClaudeProfileError extends Error {
  constructor(
    message: string,
    public readonly profileId?: string,
    public readonly code:
      | 'PROFILE_NOT_FOUND'
      | 'PROFILE_DISABLED'
      | 'PROFILE_INVALID'
      | 'COMMAND_NOT_FOUND'
      | 'NO_PROFILES' = 'PROFILE_INVALID',
  ) {
    super(message);
    this.name = 'ClaudeProfileError';
  }
}

// ─── Profile Manager ─────────────────────────────────────────────────────────

/**
 * Loads, validates, and serves Claude provider profiles from a JSON file.
 *
 * Profile loading is a security-sensitive boundary: profiles can choose
 * executables and set SDK options.  Only trusted, schema-validated profiles
 * are accepted, and a file that fails validation is refused on every lookup
 * rather than partially served.
 */
export class ClaudeProfileManager {
  private profiles = new Map<string, ClaudeProfile>();
  private defaultProfileId: string | undefined;
  private _loaded = false;
  private readonly profilesPath: string;

  constructor(opts: { profilesPath: string }) {
    this.profilesPath = opts.profilesPath;
  }

  /**
   * Load and validate profiles from disk.  Safe to call multiple times —
   * subsequent calls re-read the file (hot-reload).
   */
  load(): void {
    let raw: string;
    try {
      raw = readFileSync(this.profilesPath, 'utf-8');
    } catch {
      this.profiles.clear();
      this.defaultProfileId = undefined;
      this._loaded = true;
      return;
    }

    const parsed = JSON.parse(raw);
    const result = ClaudeProfilesFileSchema.safeParse(parsed);
    if (!result.success) {
      // Leave `_loaded` false: nothing from a refused file is ever served,
      // and the next lookup re-reads and refuses again (hot-fix friendly).
      const issues = result.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ');
      throw new ClaudeProfileError(
        `Invalid profile config at ${this.profilesPath}: ${issues}`,
        undefined,
        'PROFILE_INVALID',
      );
    }

    this.profiles.clear();
    for (const profile of result.data.profiles) {
      this.profiles.set(profile.id, profile);
    }
    this.defaultProfileId = result.data.defaultProfileId;
    this._loaded = true;
  }

  /** Ensure profiles have been loaded at least once. */
  private ensureLoaded(): void {
    if (!this._loaded) this.load();
  }

  /** Look a profile up by its exact id; retired or renamed ids resolve to nothing. */
  getProfile(id: string): ClaudeProfile | undefined {
    this.ensureLoaded();
    return this.profiles.get(id);
  }

  /** Get an enabled profile or throw. */
  requireProfile(id: string): ClaudeProfile {
    this.ensureLoaded();
    const profile = this.profiles.get(id);
    if (!profile) {
      throw new ClaudeProfileError(
        `Profile not found: ${id}`,
        id,
        'PROFILE_NOT_FOUND',
      );
    }
    if (!profile.enabled) {
      throw new ClaudeProfileError(
        `Profile is disabled: ${id}`,
        id,
        'PROFILE_DISABLED',
      );
    }
    return profile;
  }

  listEnabledProfiles(): ClaudeProfile[] {
    this.ensureLoaded();
    return Array.from(this.profiles.values()).filter((p) => p.enabled);
  }

  listAllProfiles(): ClaudeProfile[] {
    this.ensureLoaded();
    return Array.from(this.profiles.values());
  }

  getDefaultProfileId(): string | undefined {
    this.ensureLoaded();
    return this.defaultProfileId;
  }

  get hasProfiles(): boolean {
    this.ensureLoaded();
    return this.profiles.size > 0;
  }
}

// ─── Profile Resolver ────────────────────────────────────────────────────────

/**
 * Default allowed tools for server-side, non-interactive Claude usage.
 * In dontAsk mode, any tool NOT in this list is silently denied.
 */
export const DEFAULT_ALLOWED_TOOLS = [
  'Bash',
  'Read',
  'Edit',
  'Write',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
  'Task',
  'NotebookEdit',
  'Skill',
  'TodoWrite',
];

/**
 * Resolve a ClaudeProfile into a fully-formed launch configuration.
 *
 * This is the single point where profile config becomes concrete env/args.
 * Security rules enforced here:
 *   - ANTHROPIC_API_KEY is ALWAYS stripped (no pay-per-use)
 *   - ANTHROPIC_AUTH_TOKEN and ANTHROPIC_BASE_URL are ALWAYS stripped, even
 *     when the server process inherited them: a profile-backed session talks
 *     only to the native Anthropic subscription with Claude Code's own login
 *   - A profile cannot inject any other environment variable
 *   - Token values are never logged
 */
export function resolveProfile(profile: ClaudeProfile): ResolvedClaudeLaunch {
  // Start from process.env so PATH, HOME, etc. are inherited
  const env: NodeJS.ProcessEnv = { ...process.env };

  // CRITICAL: always strip pay-per-use API key
  delete env.ANTHROPIC_API_KEY;
  // ...and any inherited endpoint/token override, so a stale value in the
  // server environment can never reroute a session away from the subscription.
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.ANTHROPIC_BASE_URL;

  let executable = 'claude';
  let providerId = 'anthropic';

  if (profile.launcherType === 'command') {
    // Command launcher (a wrapper executable)
    if (!profile.command) {
      throw new ClaudeProfileError(
        `Command profile '${profile.id}' has no command`,
        profile.id,
        'COMMAND_NOT_FOUND',
      );
    }
    executable = profile.command;
    providerId = 'wrapper';

    // Command profiles are still subject to API key stripping.
    // The wrapper is responsible for setting its own auth env.
    // We do NOT set ANTHROPIC_AUTH_TOKEN here — the wrapper does that.
    delete env.ANTHROPIC_AUTH_TOKEN;
  }

  // Resolve the model
  const model = profile.model;
  const modelMode = profile.modelMode;

  // Build SDK options
  const settingSources = profile.settingSources ?? ['user', 'project'];
  const skills = profile.skills ?? 'all';
  const permissionMode = profile.permissionMode ?? 'dontAsk';
  const allowedTools = profile.allowedTools ?? DEFAULT_ALLOWED_TOOLS;
  const disallowedTools = profile.disallowedTools ?? [];

  // Build CLI args base for direct mode
  const cliArgsBase: string[] = ['--model', model];

  return {
    executable,
    env,
    model,
    modelMode,
    backend: profile.backend,
    sdkOptions: {
      settingSources,
      skills,
      permissionMode,
      allowedTools,
      disallowedTools,
    },
    cliArgsBase,
    providerId,
  };
}

// ─── Redaction helper ─────────────────────────────────────────────────────────

/**
 * Keys whose values must never appear in logs, API responses, or artifacts.
 */
export const SECRET_ENV_KEYS = [
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
] as const;

/**
 * Return a copy of `env` with all known secret values replaced by '<redacted>'.
 * Use this when logging, building error messages, or serialising diagnostics.
 */
export function redactSecrets(env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const redacted: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (SECRET_ENV_KEYS.includes(key as (typeof SECRET_ENV_KEYS)[number])) {
      redacted[key] = value ? '<redacted>' : undefined;
    } else {
      redacted[key] = value;
    }
  }
  return redacted;
}

// ─── Reasoning effort mapping ─────────────────────────────────────────────────

/**
 * Reasoning effort levels understood by Claude Code (CLI `--effort` and SDK
 * `options.effort`).
 */
export const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ClaudeEffortLevel = (typeof CLAUDE_EFFORT_LEVELS)[number];

/**
 * Map a Pi Web UI thinking level (off/minimal/low/medium/high/xhigh) to a
 * Claude effort level. Returns undefined when no level is set, so callers can
 * leave effort unspecified and let Claude Code use its own default.
 *
 * - off / minimal / low → 'low'
 * - medium              → 'medium'
 * - high                → 'high'
 * - xhigh               → 'xhigh'
 * - max                 → 'max'  (passthrough if a caller already speaks effort)
 */
export function mapThinkingLevelToEffort(level?: string | null): ClaudeEffortLevel | undefined {
  if (!level) return undefined;
  switch (level) {
    case 'off':
    case 'minimal':
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
      return 'high';
    case 'xhigh':
      return 'xhigh';
    case 'max':
      return 'max';
    default:
      return undefined;
  }
}

// ─── Thinking-level advertisement ───────────────────────────────────────────

/**
 * Thinking levels advertised per Claude model on every model surface (browser
 * `/api/models` and Internal API `/api/v1/models`). `max` is a real Claude Code
 * effort level (SDK `options.effort`, live-verified served verbatim for Sonnet
 * and Opus), while Haiku has no effort support at all and stays on the legacy
 * ceiling. Matching is substring-based on purpose: session surfaces often carry
 * resolved model ids (e.g. `claude-sonnet-5`), not the bare alias.
 */
export const CLAUDE_LEGACY_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const;
export const CLAUDE_MAX_THINKING_LEVELS = [...CLAUDE_LEGACY_THINKING_LEVELS, 'max'] as const;

export function claudeThinkingLevels(model?: string): string[] {
  const normalizedModel = model?.toLowerCase() ?? '';
  const maxSupported =
    normalizedModel.includes('sonnet')
    || normalizedModel.includes('opus')
    || normalizedModel.includes('fable');
  return maxSupported ? [...CLAUDE_MAX_THINKING_LEVELS] : [...CLAUDE_LEGACY_THINKING_LEVELS];
}

// ─── Default profile file path ───────────────────────────────────────────────

export function defaultProfilesPath(): string {
  return resolve(homedir(), '.pi-web-ui', 'claude-profiles.json');
}
