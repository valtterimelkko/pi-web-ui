import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ClaudeProfilesFileSchema, ClaudeProfileManager } from '../../../src/claude/claude-profiles.js';

/**
 * The committed example is also the restore source for the live
 * ~/.pi-web-ui/claude-profiles.json (recovery 2026-11-28), so it must stay a
 * valid, GLM-free, Sonnet-default config. Owner decision 2026-11-28: GLM has
 * nothing to do with the Claude runtime — the default Claude profile is
 * `claude-sonnet-sdk-subscription`.
 */
const examplePath = fileURLToPath(new URL('../../../../docs/claude-profiles.example.json', import.meta.url));

const GLM_MARKERS = /glm|z\.ai|bigmodel|GLM_CODING_PLAN|ANTHROPIC_DEFAULT_/i;

describe('docs/claude-profiles.example.json', () => {
  const raw = readFileSync(examplePath, 'utf-8');
  const parsed = ClaudeProfilesFileSchema.parse(JSON.parse(raw));

  it('defaults to the Claude Sonnet SDK subscription profile', () => {
    expect(parsed.defaultProfileId).toBe('claude-sonnet-sdk-subscription');
    expect(parsed.profiles.some((p) => p.id === parsed.defaultProfileId && p.enabled)).toBe(true);
  });

  it('carries no GLM/Z.ai profile, token source or model alias', () => {
    expect(GLM_MARKERS.test(raw)).toBe(false);
    for (const p of parsed.profiles) {
      expect(p.authMode ?? 'subscription').toBe('subscription');
    }
  });

  it('covers the ten Claude subscription profiles (Sonnet/Opus/Haiku x SDK, CLI direct, Channel + Fable SDK)', () => {
    const ids = parsed.profiles.map((p) => p.id).sort();
    expect(ids).toEqual([
      'claude-fable-sdk-subscription',
      'claude-haiku-channel',
      'claude-haiku-cli-direct',
      'claude-haiku-sdk-subscription',
      'claude-opus-channel',
      'claude-opus-cli-direct',
      'claude-opus-sdk-subscription',
      'claude-sonnet-channel',
      'claude-sonnet-cli-direct',
      'claude-sonnet-sdk-subscription',
    ]);
  });

  it('loads through the profile manager exactly as the live file will', () => {
    const mgr = new ClaudeProfileManager({ profilesPath: examplePath });
    expect(mgr.listEnabledProfiles().map((p) => p.id)).toHaveLength(10);
    expect(mgr.requireProfile('claude-sonnet-sdk-subscription').backend).toBe('sdk-subscription');
  });
});
