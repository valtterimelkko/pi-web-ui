import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

// Pass-through auth + rate limit so we can exercise the real router.
vi.mock('../../../src/middleware/auth.js', () => ({
  cookieAuthMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('../../../src/security/rate-limit.js', () => ({
  apiLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('../../../src/pi/index.js', () => ({
  getPiService: () => ({ getAvailableModels: vi.fn().mockResolvedValue([]) }),
}));
vi.mock('../../../src/opencode/index.js', () => ({
  getOpenCodeService: () => ({ getAvailableModels: vi.fn().mockResolvedValue([]) }),
}));
vi.mock('../../../src/antigravity/index.js', () => ({
  getAntigravityService: () => ({ getAvailableModels: vi.fn().mockResolvedValue([]) }),
}));

const getClaudeProfilesMock = vi.fn();
vi.mock('../../../src/claude/index.js', () => ({
  getClaudeProfiles: () => getClaudeProfilesMock(),
}));

describe('GET /api/models?sdkType=claude', () => {
  let app: express.Application;

  beforeEach(async () => {
    getClaudeProfilesMock.mockReset();
    const { default: modelsRouter } = await import('../../../src/routes/models.js');
    app = express();
    app.use(express.json());
    app.use('/api/models', modelsRouter);
  });

  it('surfaces base Claude aliases plus profile-backed entries, every one under provider anthropic', async () => {
    getClaudeProfilesMock.mockReturnValue([
      { id: 'claude-sonnet-sdk-subscription', label: 'Claude Sonnet — SDK subscription', baseUrl: 'https://api.z.ai/api/anthropic', backend: 'sdk-subscription', model: 'sonnet' },
      { id: 'claude-opus-cli-direct', label: 'Claude Opus — CLI direct', baseUrl: undefined, backend: 'cli-direct', model: 'opus' },
    ]);

    const res = await request(app).get('/api/models?sdkType=claude').expect(200);
    const ids = res.body.models.map((m: { id: string }) => m.id);

    expect(ids).toContain('sonnet');
    expect(ids).toContain('opus');
    expect(ids).toContain('haiku');
    expect(ids).toContain('fable');
    expect(ids).toContain('profile:claude-sonnet-sdk-subscription');
    expect(ids).toContain('profile:claude-opus-cli-direct');

    // GLM/Z.ai Claude profiles are retired: the browser model list never groups
    // a Claude entry under another provider, whatever the profile object carries.
    for (const m of res.body.models) expect(m.provider, m.id).toBe('anthropic');

    const sonnet = res.body.models.find((m: { id: string }) => m.id === 'profile:claude-sonnet-sdk-subscription');
    expect(sonnet.displayName).toBe('Claude Sonnet — SDK subscription');
    expect(sonnet.backend).toBe('sdk-subscription');
    expect(sonnet.claudeModel).toBe('sonnet');

    const native = res.body.models.find((m: { id: string }) => m.id === 'profile:claude-opus-cli-direct');
    expect(native.provider).toBe('anthropic');
    expect(native.backend).toBe('cli-direct');
    expect(native.claudeModel).toBe('opus');
  });

  it('advertises model-aware thinking levels including max for sonnet/opus', async () => {
    getClaudeProfilesMock.mockReturnValue([
      { id: 'claude-sonnet-sdk', label: 'Claude Sonnet — SDK', baseUrl: undefined, backend: 'sdk-subscription', model: 'sonnet' },
      { id: 'claude-haiku-sdk', label: 'Claude Haiku — SDK', baseUrl: undefined, backend: 'sdk-subscription', model: 'haiku' },
    ]);

    const res = await request(app).get('/api/models?sdkType=claude').expect(200);
    const byId = new Map(res.body.models.map((m: { id: string }) => [m.id, m]));

    // Base aliases: sonnet/opus support max, haiku stays on the legacy ceiling.
    expect(byId.get('sonnet').thinkingLevels).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(byId.get('opus').thinkingLevels).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(byId.get('haiku').thinkingLevels).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh']);
    // Fable supports max like Sonnet/Opus.
    expect(byId.get('fable').thinkingLevels).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

    // Profile entries mirror the same model-aware levels.
    expect(byId.get('profile:claude-sonnet-sdk').thinkingLevels).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(byId.get('profile:claude-haiku-sdk').thinkingLevels).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh']);
  });

  it('returns only aliases and exact versions when no profiles are enabled', async () => {
    getClaudeProfilesMock.mockReturnValue([]);

    const res = await request(app).get('/api/models?sdkType=claude').expect(200);
    const ids = res.body.models.map((m: { id: string }) => m.id);

    expect(ids).toEqual(['sonnet', 'opus', 'haiku', 'fable', 'claude-sonnet-5-5', 'claude-opus-5-5']);
    expect(ids.some((id: string) => id.startsWith('profile:'))).toBe(false);
  });
});
