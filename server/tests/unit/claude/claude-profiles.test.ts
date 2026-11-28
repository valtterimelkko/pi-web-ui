import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  ClaudeProfileSchema,
  ClaudeProfilesFileSchema,
  ClaudeProfileManager,
  ClaudeProfileError,
  resolveProfile,
  mapThinkingLevelToEffort,
  claudeThinkingLevels,
  CLAUDE_LEGACY_THINKING_LEVELS,
  CLAUDE_MAX_THINKING_LEVELS,
  redactSecrets,
  DEFAULT_ALLOWED_TOOLS,
  defaultProfilesPath,
  type ClaudeProfile,
} from '../../../src/claude/claude-profiles.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeTmpDir(): string {
  const dir = join(tmpdir(), `claude-profile-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function nativeClaudeProfile(): ClaudeProfile {
  return ClaudeProfileSchema.parse({
    id: 'claude-sonnet-sdk',
    label: 'Claude Sonnet via SDK subscription',
    backend: 'sdk-subscription',
    launcherType: 'native-env',
    authMode: 'subscription',
    model: 'sonnet',
    skills: 'all',
  });
}

function commandWrapperProfile(): ClaudeProfile {
  return ClaudeProfileSchema.parse({
    id: 'cmd-wrapper',
    label: 'Wrapper',
    backend: 'cli-direct',
    launcherType: 'command',
    command: '/usr/local/bin/my-claude-wrapper',
    model: 'sonnet',
  });
}

/**
 * The shape GLM-through-Claude profiles had before they were retired
 * (owner decision, 2026-11-28): a Z.ai base URL, a bearer token from the
 * environment and Claude model aliases remapped onto GLM models. It must not
 * load any more — a profile carrying these fields is refused, never silently
 * relabelled as a native Claude profile.
 */
function retiredTokenBackedProfile(): Record<string, unknown> {
  return {
    id: 'glm53-claude-sdk-native-profile',
    label: 'GLM 5.3 — Claude SDK',
    backend: 'sdk-subscription',
    launcherType: 'native-env',
    baseUrl: 'https://api.z.ai/api/anthropic',
    authTokenEnv: 'GLM_CODING_PLAN_TOKEN',
    authMode: 'anthropic-compatible-token',
    model: 'sonnet',
    modelAliases: {
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-5.3[1m]',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-4.7',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.3[1m]',
    },
    env: {
      API_TIMEOUT_MS: '3000000',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000',
    },
  };
}

// ─── Schema tests ─────────────────────────────────────────────────────────────

describe('ClaudeProfileSchema', () => {
  it('parses a native Claude subscription profile with defaults', () => {
    const profile = nativeClaudeProfile();
    expect(profile.authMode).toBe('subscription');
    expect(profile.model).toBe('sonnet');
    expect(profile.modelMode).toBe('claude-alias');
    expect(profile.settingSources).toEqual(['user', 'project']);
    expect(profile.permissionMode).toBe('dontAsk');
    expect(profile.maxConcurrent).toBe(8);
    expect(profile.enabled).toBe(true);
  });

  it('rejects an invalid backend', () => {
    const result = ClaudeProfileSchema.safeParse({
      id: 'bad',
      label: 'Bad',
      backend: 'invalid',
      launcherType: 'native-env',
      model: 'sonnet',
    });
    expect(result.success).toBe(false);
  });

  it('rejects a profile with no model', () => {
    const result = ClaudeProfileSchema.safeParse({
      id: 'bad',
      label: 'Bad',
      backend: 'sdk-subscription',
      launcherType: 'native-env',
    });
    expect(result.success).toBe(false);
  });

  it('accepts skills as "all", array, or empty array', () => {
    for (const skills of ['all', ['pdf', 'docx'], []]) {
      const profile = ClaudeProfileSchema.parse({
        id: 'test',
        label: 'Test',
        backend: 'sdk-subscription',
        launcherType: 'native-env',
        model: 'sonnet',
        skills,
      });
      expect(profile.skills).toEqual(skills);
    }
  });

  it('rejects the retired token-backed auth mode', () => {
    const result = ClaudeProfileSchema.safeParse({
      id: 'token-backed',
      label: 'Token backed',
      backend: 'sdk-subscription',
      launcherType: 'native-env',
      authMode: 'anthropic-compatible-token',
      model: 'sonnet',
    });
    expect(result.success).toBe(false);
  });

  it('drops the retired provider fields (no base URL, token source, model aliases or env block)', () => {
    const parsed = ClaudeProfileSchema.parse({
      ...nativeClaudeProfile(),
      baseUrl: 'https://api.example.invalid/anthropic',
      authTokenEnv: 'SOME_PROVIDER_TOKEN',
      authTokenPath: '/run/secrets/some-provider-token',
      modelAliases: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'some-model[1m]' },
      env: { API_TIMEOUT_MS: '3000000' },
    }) as unknown as Record<string, unknown>;
    expect(parsed.baseUrl).toBeUndefined();
    expect(parsed.authTokenEnv).toBeUndefined();
    expect(parsed.authTokenPath).toBeUndefined();
    expect(parsed.modelAliases).toBeUndefined();
    expect(parsed.env).toBeUndefined();
  });
});

// ─── Profile file schema ──────────────────────────────────────────────────────

describe('ClaudeProfilesFileSchema', () => {
  it('parses a file with profiles and defaultProfileId', () => {
    const result = ClaudeProfilesFileSchema.parse({
      profiles: [nativeClaudeProfile(), commandWrapperProfile()],
      defaultProfileId: 'claude-sonnet-sdk',
    });
    expect(result.profiles).toHaveLength(2);
    expect(result.defaultProfileId).toBe('claude-sonnet-sdk');
  });
});

// ─── Profile Manager tests ────────────────────────────────────────────────────

describe('ClaudeProfileManager', () => {
  let tmpDir: string;
  let profilesPath: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    profilesPath = join(tmpDir, 'claude-profiles.json');
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('loads profiles from a valid file', () => {
    writeFileSync(
      profilesPath,
      JSON.stringify({
        profiles: [nativeClaudeProfile(), commandWrapperProfile()],
        defaultProfileId: 'claude-sonnet-sdk',
      }),
    );
    const mgr = new ClaudeProfileManager({ profilesPath });
    mgr.load();
    expect(mgr.hasProfiles).toBe(true);
    expect(mgr.getProfile('claude-sonnet-sdk')?.label).toBe('Claude Sonnet via SDK subscription');
    expect(mgr.getDefaultProfileId()).toBe('claude-sonnet-sdk');
  });

  it('does not resolve the retired GLM profile ids under any spelling', () => {
    writeFileSync(
      profilesPath,
      JSON.stringify({ profiles: [nativeClaudeProfile()], defaultProfileId: 'claude-sonnet-sdk' }),
    );
    const mgr = new ClaudeProfileManager({ profilesPath });
    mgr.load();
    for (const retired of [
      'glm53-claude-sdk-native-profile',
      'glm52-claude-sdk-native-profile',
      'glm53-claude-cli-direct',
      'glm52-claude-sdk',
    ]) {
      expect(mgr.getProfile(retired)).toBeUndefined();
      expect(() => mgr.requireProfile(retired)).toThrow(/Profile not found/);
    }
  });

  it('refuses a config that still carries a token-backed profile instead of relabelling it', () => {
    writeFileSync(
      profilesPath,
      JSON.stringify({
        profiles: [retiredTokenBackedProfile(), nativeClaudeProfile()],
        defaultProfileId: 'glm53-claude-sdk-native-profile',
      }),
    );
    const mgr = new ClaudeProfileManager({ profilesPath });
    let thrown: unknown;
    try {
      mgr.load();
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ClaudeProfileError);
    expect((thrown as ClaudeProfileError).code).toBe('PROFILE_INVALID');
    expect((thrown as Error).message).toMatch(/profiles\.0\.authMode/);
    // Nothing half-loaded: the refused file is never served, so every later
    // profile lookup keeps refusing rather than falling back to something else.
    expect(() => mgr.listEnabledProfiles()).toThrow(ClaudeProfileError);
    expect(() => mgr.getProfile('claude-sonnet-sdk')).toThrow(ClaudeProfileError);
  });

  it('does not alias unrelated unknown ids (still PROFILE_NOT_FOUND)', () => {
    writeFileSync(
      profilesPath,
      JSON.stringify({ profiles: [nativeClaudeProfile()], defaultProfileId: 'claude-sonnet-sdk' }),
    );
    const mgr = new ClaudeProfileManager({ profilesPath });
    mgr.load();
    expect(() => mgr.requireProfile('totally-unknown')).toThrow(/Profile not found/);
  });

  it('returns empty when file does not exist', () => {
    const mgr = new ClaudeProfileManager({ profilesPath: join(tmpDir, 'nope.json') });
    mgr.load();
    expect(mgr.hasProfiles).toBe(false);
    expect(mgr.listEnabledProfiles()).toEqual([]);
  });

  it('throws on invalid profile file', () => {
    writeFileSync(profilesPath, JSON.stringify({ profiles: 'not-an-array' }));
    const mgr = new ClaudeProfileManager({ profilesPath });
    expect(() => mgr.load()).toThrow(ClaudeProfileError);
  });

  it('requireProfile throws on missing profile', () => {
    writeFileSync(profilesPath, JSON.stringify({ profiles: [] }));
    const mgr = new ClaudeProfileManager({ profilesPath });
    mgr.load();
    expect(() => mgr.requireProfile('nonexistent')).toThrow(ClaudeProfileError);
  });

  it('requireProfile throws on disabled profile', () => {
    const p = nativeClaudeProfile();
    p.enabled = false;
    writeFileSync(profilesPath, JSON.stringify({ profiles: [p] }));
    const mgr = new ClaudeProfileManager({ profilesPath });
    mgr.load();
    expect(() => mgr.requireProfile(p.id)).toThrow(ClaudeProfileError);
  });

  it('listEnabledProfiles filters out disabled profiles', () => {
    const p1 = nativeClaudeProfile();
    const p2 = commandWrapperProfile();
    p2.enabled = false;
    writeFileSync(profilesPath, JSON.stringify({ profiles: [p1, p2] }));
    const mgr = new ClaudeProfileManager({ profilesPath });
    mgr.load();
    const enabled = mgr.listEnabledProfiles();
    expect(enabled).toHaveLength(1);
    expect(enabled[0].id).toBe('claude-sonnet-sdk');
  });

  it('lazy-loads on first access', () => {
    writeFileSync(
      profilesPath,
      JSON.stringify({ profiles: [nativeClaudeProfile()] }),
    );
    const mgr = new ClaudeProfileManager({ profilesPath });
    // No explicit load() call
    expect(mgr.getProfile('claude-sonnet-sdk')).toBeDefined();
  });
});

// ─── Profile Resolver tests ───────────────────────────────────────────────────

describe('resolveProfile', () => {
  const origEnv = { ...process.env };

  afterEach(() => {
    // Restore env
    for (const key of Object.keys(process.env)) {
      if (!(key in origEnv)) delete process.env[key];
    }
    Object.assign(process.env, origEnv);
  });

  it('ALWAYS strips ANTHROPIC_API_KEY even if set in process.env', () => {
    process.env.ANTHROPIC_API_KEY = 'should-be-stripped';
    const resolved = resolveProfile(nativeClaudeProfile());
    expect(resolved.env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('never sets ANTHROPIC_BASE_URL or ANTHROPIC_AUTH_TOKEN, and strips stale inherited ones', () => {
    delete process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_BASE_URL = 'https://stale.example.invalid/anthropic';
    process.env.ANTHROPIC_AUTH_TOKEN = 'stale-token';
    const resolved = resolveProfile(nativeClaudeProfile());
    expect(resolved.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(resolved.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(resolved.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(resolved.providerId).toBe('anthropic');
  });

  it('never remaps the Claude model aliases', () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL;
    delete process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL;
    delete process.env.ANTHROPIC_DEFAULT_OPUS_MODEL;
    const resolved = resolveProfile(nativeClaudeProfile());
    expect(resolved.env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBeUndefined();
    expect(resolved.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBeUndefined();
    expect(resolved.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
    expect(resolved.model).toBe('sonnet');
    expect(resolved.modelMode).toBe('claude-alias');
  });

  it('applies no profile env block (a profile cannot inject environment variables)', () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.API_TIMEOUT_MS;
    delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    const profile = ClaudeProfileSchema.parse({
      ...nativeClaudeProfile(),
      env: { API_TIMEOUT_MS: '3000000', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000' },
    });
    const resolved = resolveProfile(profile);
    expect(resolved.env.API_TIMEOUT_MS).toBeUndefined();
    expect(resolved.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
  });

  it('throws when command profile has no command', () => {
    const profile = ClaudeProfileSchema.parse({
      id: 'cmd-no-command',
      label: 'Missing command',
      backend: 'cli-direct',
      launcherType: 'command',
      model: 'sonnet',
    });
    expect(() => resolveProfile(profile)).toThrow(ClaudeProfileError);
  });

  it('uses command executable for command launcher type', () => {
    const resolved = resolveProfile(commandWrapperProfile());
    expect(resolved.executable).toBe('/usr/local/bin/my-claude-wrapper');
    expect(resolved.providerId).toBe('wrapper');
    expect(resolved.env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('passes through sdkOptions correctly', () => {
    delete process.env.ANTHROPIC_API_KEY;
    const resolved = resolveProfile(nativeClaudeProfile());
    expect(resolved.sdkOptions.settingSources).toEqual(['user', 'project']);
    expect(resolved.sdkOptions.skills).toBe('all');
    expect(resolved.sdkOptions.permissionMode).toBe('dontAsk');
    expect(resolved.sdkOptions.allowedTools).toEqual(DEFAULT_ALLOWED_TOOLS);
  });

  it('builds cliArgsBase with --model', () => {
    const resolved = resolveProfile(nativeClaudeProfile());
    expect(resolved.cliArgsBase).toEqual(['--model', 'sonnet']);
  });

  it('preserves PATH and HOME from process.env', () => {
    delete process.env.ANTHROPIC_API_KEY;
    const resolved = resolveProfile(nativeClaudeProfile());
    expect(resolved.env.PATH).toBe(process.env.PATH);
    expect(resolved.env.HOME).toBe(process.env.HOME);
  });
});

// ─── Reasoning effort mapping ───────────────────────────────────────────────────

describe('mapThinkingLevelToEffort', () => {
  it('maps off/minimal/low to "low"', () => {
    expect(mapThinkingLevelToEffort('off')).toBe('low');
    expect(mapThinkingLevelToEffort('minimal')).toBe('low');
    expect(mapThinkingLevelToEffort('low')).toBe('low');
  });

  it('maps medium/high/xhigh straight through', () => {
    expect(mapThinkingLevelToEffort('medium')).toBe('medium');
    expect(mapThinkingLevelToEffort('high')).toBe('high');
    expect(mapThinkingLevelToEffort('xhigh')).toBe('xhigh');
  });

  it('passes through "max"', () => {
    expect(mapThinkingLevelToEffort('max')).toBe('max');
  });

  it('returns undefined for missing or unknown levels', () => {
    expect(mapThinkingLevelToEffort(undefined)).toBeUndefined();
    expect(mapThinkingLevelToEffort(null)).toBeUndefined();
    expect(mapThinkingLevelToEffort('')).toBeUndefined();
    expect(mapThinkingLevelToEffort('bananas')).toBeUndefined();
  });
});

// ─── Thinking-level advertisement ─────────────────────────────────────────────

describe('claudeThinkingLevels', () => {
  it('advertises max for the Claude models that support effort (by alias or resolved id)', () => {
    for (const model of ['sonnet', 'opus', 'fable', 'claude-sonnet-5', 'profile:claude-opus-sdk-subscription']) {
      expect(claudeThinkingLevels(model), model).toEqual([...CLAUDE_MAX_THINKING_LEVELS]);
    }
  });

  it('keeps the legacy ceiling for Haiku, unknown and unlabelled models', () => {
    for (const model of ['haiku', 'claude-haiku-5', 'some-other-model', undefined]) {
      expect(claudeThinkingLevels(model), String(model)).toEqual([...CLAUDE_LEGACY_THINKING_LEVELS]);
    }
  });
});

// ─── Secret redaction tests ───────────────────────────────────────────────────

describe('redactSecrets', () => {
  it('redacts ANTHROPIC_AUTH_TOKEN and ANTHROPIC_API_KEY', () => {
    const redacted = redactSecrets({
      ANTHROPIC_AUTH_TOKEN: 'secret-token',
      ANTHROPIC_API_KEY: 'secret-key',
      PATH: '/usr/bin',
      HOME: '/root',
    });
    expect(redacted.ANTHROPIC_AUTH_TOKEN).toBe('<redacted>');
    expect(redacted.ANTHROPIC_API_KEY).toBe('<redacted>');
    expect(redacted.PATH).toBe('/usr/bin');
    expect(redacted.HOME).toBe('/root');
  });

  it('handles undefined values', () => {
    const redacted = redactSecrets({
      ANTHROPIC_API_KEY: undefined,
      PATH: '/usr/bin',
    });
    expect(redacted.ANTHROPIC_API_KEY).toBeUndefined();
    expect(redacted.PATH).toBe('/usr/bin');
  });
});

// ─── defaultProfilesPath ──────────────────────────────────────────────────────

describe('defaultProfilesPath', () => {
  it('returns ~/.pi-web-ui/claude-profiles.json', () => {
    const p = defaultProfilesPath();
    expect(p).toContain('.pi-web-ui');
    expect(p).toContain('claude-profiles.json');
  });
});
