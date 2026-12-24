import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ClaudeService } from '../../../src/claude/claude-service.js';
import { ClaudeSdkService } from '../../../src/claude/claude-sdk-service.js';
import { join } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

/**
 * Verifies the base-alias routing rule: a bare Claude alias (sonnet/opus/haiku)
 * must resolve to the native Claude SDK profile for that model, never the
 * configured default profile (which may be another backend or model).
 */
describe('ClaudeService base-alias routing', () => {
  let tmpDir: string;
  let registryPath: string;
  let sessionDir: string;
  let profilesPath: string;

  beforeEach(() => {
    // Explicit fixture capability; clean CI need not install a native CLI.
    vi.spyOn(ClaudeSdkService.prototype, 'isHealthy').mockResolvedValue(true);
    tmpDir = mkdtempSync(join(tmpdir(), 'claude-alias-test-'));
    registryPath = join(tmpDir, 'registry.json');
    sessionDir = join(tmpDir, 'sessions');
    profilesPath = join(tmpDir, 'profiles.json');
    writeFileSync(profilesPath, JSON.stringify({
      defaultProfileId: 'sonnet-cli-direct',
      profiles: [
        { id: 'sonnet-cli-direct', label: 'Sonnet CLI direct', backend: 'cli-direct', launcherType: 'native-env',
          model: 'sonnet', skills: 'all' },
        { id: 'claude-sonnet-sdk', label: 'Claude Sonnet SDK', backend: 'sdk-subscription', launcherType: 'native-env',
          model: 'sonnet', skills: 'all' },
        { id: 'claude-opus-sdk', label: 'Claude Opus SDK', backend: 'sdk-subscription', launcherType: 'native-env',
          model: 'opus', skills: 'all' },
        { id: 'claude-fable-sdk', label: 'Claude Fable SDK', backend: 'sdk-subscription', launcherType: 'native-env',
          model: 'fable', skills: 'all' },
        { id: 'claude-channel', label: 'Claude Channel', backend: 'channel', launcherType: 'native-env',
          model: 'sonnet', skills: 'all' },
      ],
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function svc() {
    return new ClaudeService({
      claudeSessionDir: sessionDir, registryPath, useChannel: false, useSdk: true, profilesPath,
    });
  }

  function entryOf(sessionId: string): Record<string, unknown> | undefined {
    const reg = JSON.parse(readFileSync(registryPath, 'utf-8'));
    return reg.entries.find((e: { id: string }) => e.id === sessionId);
  }

  function profileOf(sessionId: string): string | undefined {
    return entryOf(sessionId)?.claudeProfileId as string | undefined;
  }

  it('routes bare "sonnet" to the native Claude SDK profile, not the CLI-direct default', async () => {
    const { sessionId } = await svc().createSession(tmpDir, 'sonnet');
    expect(profileOf(sessionId)).toBe('claude-sonnet-sdk');
  });

  it('routes bare "opus" to the native Claude opus profile', async () => {
    const { sessionId } = await svc().createSession(tmpDir, 'opus');
    expect(profileOf(sessionId)).toBe('claude-opus-sdk');
  });

  it('routes bare "fable" to the native Claude fable profile, not the default', async () => {
    const { sessionId } = await svc().createSession(tmpDir, 'fable');
    expect(profileOf(sessionId)).toBe('claude-fable-sdk');
  });

  it('keeps fable as its own alias when the model is switched (never collapses to sonnet)', async () => {
    const service = svc();
    const { sessionId } = await service.createSession(tmpDir, 'sonnet');
    expect(await service.setModel(sessionId, 'fable')).toBe('fable');
    expect(entryOf(sessionId)).toMatchObject({ model: 'fable' });
  });

  it('runs an exact model id as asked, on its own family profile, never the default profile model', async () => {
    const { sessionId } = await svc().createSession(tmpDir, 'claude-opus-5-5');
    expect(entryOf(sessionId)).toMatchObject({ model: 'claude-opus-5-5', claudeProfileId: 'claude-opus-sdk' });
  });

  it('keeps the exact version on set_model and refuses a model it does not know', async () => {
    const service = svc();
    const { sessionId } = await service.createSession(tmpDir, 'sonnet');
    expect(await service.setModel(sessionId, 'claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(entryOf(sessionId)).toMatchObject({ model: 'claude-opus-5-5' });
    await expect(service.setModel(sessionId, 'gpt-6')).rejects.toThrow(/gpt-6/);
    expect(entryOf(sessionId)).toMatchObject({ model: 'claude-opus-5-5' });
  });

  it('honors an explicit non-default profileId', async () => {
    const { sessionId } = await svc().createSession(tmpDir, 'sonnet', undefined, 'sonnet-cli-direct');
    expect(profileOf(sessionId)).toBe('sonnet-cli-direct');
    expect(entryOf(sessionId)).toMatchObject({ claudeProfileBackend: 'cli-direct', claudeProviderId: 'anthropic' });
  });

  it('rejects an empty explicit profile id instead of treating it as no selection', async () => {
    const service = svc();
    await expect(service.createSession(tmpDir, 'sonnet', undefined, '')).rejects.toThrow(/profile|empty|invalid/i);
    expect(() => readFileSync(registryPath, 'utf-8')).toThrow();
  });

  it('fails closed when an explicit profile id is unknown instead of creating a direct fallback session', async () => {
    const service = svc();
    await expect(service.createSession(tmpDir, 'sonnet', undefined, 'missing-profile')).rejects.toThrow(/missing-profile|profile/i);
    expect(() => readFileSync(registryPath, 'utf-8')).toThrow();
  });

  it('fails closed when an explicit profile backend is unavailable instead of creating a direct fallback session', async () => {
    const service = svc();
    await expect(service.createSession(tmpDir, 'sonnet', undefined, 'claude-channel')).rejects.toThrow(/claude-channel|channel|unavailable|healthy/i);
    expect(() => readFileSync(registryPath, 'utf-8')).toThrow();
  });

  it('checks an explicit SDK backend once so health cannot race into direct fallback', async () => {
    const service = svc();
    const sdk = (service as any).sdkService;
    sdk.isHealthy = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const { sessionId } = await service.createSession(tmpDir, 'sonnet', undefined, 'claude-sonnet-sdk');
    expect(sdk.isHealthy).toHaveBeenCalledTimes(1);
    expect(entryOf(sessionId)).toMatchObject({
      model: 'sonnet',
      claudeProfileId: 'claude-sonnet-sdk',
      claudeProfileBackend: 'sdk-subscription',
      claudeProviderId: 'anthropic',
    });
  });

  it('persists the exact profile tuple for an available channel profile', async () => {
    const service = svc();
    (service as any).channelService = {
      isHealthy: vi.fn().mockResolvedValue(true),
      createSession: vi.fn().mockResolvedValue({ sessionId: 'channel-session', claudeSessionId: 'channel-native' }),
    };
    const { sessionId } = await service.createSession(tmpDir, 'sonnet', undefined, 'claude-channel');
    expect(entryOf(sessionId)).toMatchObject({
      model: 'sonnet',
      claudeProfileId: 'claude-channel',
      claudeProfileBackend: 'channel',
      claudeProviderId: 'anthropic',
    });
  });
});
