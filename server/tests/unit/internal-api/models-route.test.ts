import { describe, it, expect, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'http';
import { Readable, Writable } from 'stream';
import { createModelsRoutes, type ModelsRoutesDeps } from '../../../src/internal-api/routes/models.js';

function createMockReq(
  body?: unknown,
  method = 'POST',
  url = '/api/v1/models/refresh',
): IncomingMessage {
  const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const req = Readable.from(payload) as unknown as IncomingMessage;
  req.url = url;
  req.method = method;
  req.headers = {};
  return req;
}

function createMockRes(): ServerResponse & { body: string; statusCode: number } {
  const chunks: Buffer[] = [];
  const res = new Writable({
    write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      chunks.push(chunk);
      callback();
    },
  }) as unknown as ServerResponse & { body: string; statusCode: number };

  res.statusCode = 200;
  res.setHeader = vi.fn();
  res.writeHead = vi.fn(function (this: typeof res, code: number) {
    res.statusCode = code;
    return this;
  });
  res.end = vi.fn(function (this: typeof res, data?: string) {
    if (data) chunks.push(Buffer.from(data));
    res.body = Buffer.concat(chunks).toString();
    return this;
  });
  res.getHeader = vi.fn();
  return res;
}

function makeDeps(opencodeOverrides: Record<string, unknown>) {
  return {
    piService: { getAvailableModels: vi.fn().mockResolvedValue([]) },
    claudeService: { isAvailable: vi.fn().mockResolvedValue(false) },
    antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) },
    opencodeService: {
      isAvailable: vi.fn().mockResolvedValue(true),
      isEnabled: vi.fn().mockReturnValue(true),
      ...opencodeOverrides,
    },
  } as any;
}

describe('createModelsRoutes — handleListModels', () => {
  it('hides Internal-API-blocked Pi providers while retaining openai-codex', async () => {
    const routes = createModelsRoutes({
      piService: {
        getAvailableModels: vi.fn().mockResolvedValue([
          { id: 'gpt-5.5', name: 'GPT-5.5', provider: 'openai' },
          { id: 'openai/gpt-5.5', name: 'GPT-5.5 via OpenRouter', provider: 'openrouter' },
          { id: 'gpt-5.5', name: 'GPT-5.5 Codex', provider: 'openai-codex' },
          { id: 'claude-sonnet-4', name: 'Claude Sonnet 4', provider: 'anthropic' },
        ]),
      } as any,
      claudeService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      blockedPiProviders: ['openai', 'openrouter'],
    });
    const res = createMockRes();

    await routes.handleListModels(
      createMockReq(undefined, 'GET', '/api/v1/models?runtime=pi'),
      res,
    );

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).models.pi.map((model: { provider: string }) => model.provider)).toEqual([
      'openai-codex',
      'anthropic',
    ]);
  });

  it('serves the OpenRouter and direct openai catalogues by default (liberated 2026-09-11)', async () => {
    // No explicit blockedPiProviders: exercises the shipped config default
    // (both metered gateway/direct providers served; env override re-blocks).
    const routes = createModelsRoutes({
      piService: {
        getAvailableModels: vi.fn().mockResolvedValue([
          { id: 'gpt-5.5', name: 'GPT-5.5', provider: 'openai' },
          { id: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash', provider: 'openrouter' },
          { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', provider: 'openrouter' },
          { id: 'gpt-5.5', name: 'GPT-5.5 Codex', provider: 'openai-codex' },
        ]),
      } as unknown as ModelsRoutesDeps['piService'],
      claudeService: { isAvailable: vi.fn().mockResolvedValue(false) } as unknown as ModelsRoutesDeps['claudeService'],
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false) } as unknown as ModelsRoutesDeps['opencodeService'],
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) } as unknown as ModelsRoutesDeps['antigravityService'],
    });
    const res = createMockRes();

    await routes.handleListModels(
      createMockReq(undefined, 'GET', '/api/v1/models?runtime=pi'),
      res,
    );

    expect(res.statusCode).toBe(200);
    const providers = JSON.parse(res.body).models.pi.map((model: { provider: string }) => model.provider);
    expect(providers).toContain('openrouter');
    expect(providers).toContain('openai');
    expect(providers).toContain('openai-codex');
  });

  it('publishes Pi SDK thinking levels including max for GPT-5.6 models', async () => {
    const routes = createModelsRoutes({
      piService: {
        getAvailableModels: vi.fn().mockResolvedValue([
          {
            id: 'openai-codex/gpt-5.6-luna',
            name: 'GPT-5.6 Luna',
            provider: 'openai-codex',
            reasoning: true,
            thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
          },
        ]),
      } as any,
      claudeService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
    });
    const res = createMockRes();

    await routes.handleListModels(
      createMockReq(undefined, 'GET', '/api/v1/models?runtime=pi'),
      res,
    );

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).models.pi[0]).toMatchObject({
      id: 'openai-codex/gpt-5.6-luna',
      thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    });
  });

  it('publishes the Command Code-backed DeepSeek V4.1 Flash with a provider-qualified selector', async () => {
    const routes = createModelsRoutes({
      piService: {
        getAvailableModels: vi.fn().mockResolvedValue([
          {
            id: 'deepseek/deepseek-v4.1-flash',
            name: 'DeepSeek V4.1 Flash',
            provider: 'commandcode',
            reasoning: true,
            input: ['text', 'image'],
            contextWindow: 1000000,
            maxTokens: 64000,
            thinkingLevelMap: {
              off: null,
              minimal: null,
              low: 'low',
              medium: null,
              high: 'high',
              xhigh: null,
              max: 'max',
            },
          },
        ]),
      } as any,
      claudeService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
    });
    const res = createMockRes();

    await routes.handleListModels(
      createMockReq(undefined, 'GET', '/api/v1/models?runtime=pi'),
      res,
    );

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).models.pi[0]).toMatchObject({
      id: 'deepseek/deepseek-v4.1-flash',
      selector: 'commandcode/deepseek/deepseek-v4.1-flash',
      provider: 'commandcode',
      displayName: 'DeepSeek V4.1 Flash',
      thinkingLevels: ['low', 'high', 'max'],
    });
  });

  it('labels the Claude sonnet, opus, haiku and fable aliases with the models they launch', async () => {
    const profile = (model: string) => ({ id: `native-${model}`, label: model, model, backend: 'sdk-subscription' });
    const routes = createModelsRoutes({
      piService: { getAvailableModels: vi.fn().mockResolvedValue([]) } as any,
      claudeService: {
        isAvailable: vi.fn().mockResolvedValue(true),
        getProfiles: vi.fn().mockReturnValue([profile('sonnet'), profile('opus'), profile('haiku'), profile('fable')]),
      } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
    });
    const res = createMockRes();

    await routes.handleListModels(createMockReq(undefined, 'GET', '/api/v1/models?runtime=claude'), res);

    const names = Object.fromEntries(JSON.parse(res.body).models.claude
      .filter((m: { id: string }) => ['sonnet', 'opus', 'haiku', 'fable'].includes(m.id))
      .map((m: { id: string; displayName: string }) => [m.id, m.displayName]));
    expect(names).toEqual({
      sonnet: 'Claude Sonnet 5.6',
      opus: 'Claude Opus 5.6',
      haiku: 'Claude Haiku 5.5',
      fable: 'Claude Fable 5.2',
    });
    const fable = JSON.parse(res.body).models.claude.find((m: { id: string }) => m.id === 'fable');
    expect(fable).toMatchObject({ selector: 'fable', provider: 'anthropic' });
    expect(fable.thinkingLevels).toContain('max');
    // The previous versions stay selectable by exact id, with the id as the selector.
    const pinned = JSON.parse(res.body).models.claude.find((m: { id: string }) => m.id === 'claude-opus-5-5');
    expect(pinned).toMatchObject({ selector: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', provider: 'anthropic' });
    expect(pinned.backend).toBeUndefined();
  });

  it('publishes zai/glm-5.3-flash with only its catalogued low/high/max levels', async () => {
    // Metadata shape mirrors the SDK dynamic model store entry exactly:
    // `null` in the map means "not supported" and must not surface as a
    // selectable level, and missing map keys (off/minimal/xhigh) likewise.
    const routes = createModelsRoutes({
      piService: {
        getAvailableModels: vi.fn().mockResolvedValue([
          {
            id: 'glm-5.3-flash',
            name: 'GLM-5.3-Flash',
            provider: 'zai',
            reasoning: true,
            input: ['text', 'image'],
            contextWindow: 1000000,
            maxTokens: 131072,
            thinkingLevelMap: {
              off: null,
              minimal: null,
              low: 'low',
              medium: null,
              high: 'high',
              xhigh: null,
              max: 'max',
            },
            compat: {
              supportsStore: false,
              supportsDeveloperRole: false,
              supportsReasoningEffort: true,
              maxTokensField: 'max_tokens',
              thinkingFormat: 'zai',
              zaiToolStream: true,
            },
          },
        ]),
      } as any,
      claudeService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
    });
    const res = createMockRes();

    await routes.handleListModels(
      createMockReq(undefined, 'GET', '/api/v1/models?runtime=pi'),
      res,
    );

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).models.pi[0]).toMatchObject({
      id: 'glm-5.3-flash',
      selector: 'zai/glm-5.3-flash',
      reasoning: true,
      thinkingLevels: ['low', 'high', 'max'],
    });
  });

  it('publishes google provider models with their catalogued thinking levels across all four families', async () => {
    // Metadata shapes mirror the SDK dynamic model store's google entries
    // exactly (API-key Gemini via auth.json, never credentials in-repo).
    // `null` in a thinkingLevelMap means "explicitly unsupported": Gemini 3.x
    // flash thinking cannot be disabled (off: null), xhigh/max are absent.
    // Models with no map at all (gemini-2.5-*, deep-research-*, computer-use)
    // get the full generic range off..high; gemma-4 maps minimal/high only.
    const routes = createModelsRoutes({
      piService: {
        getAvailableModels: vi.fn().mockResolvedValue([
          {
            id: 'gemini-3.5-flash-lite',
            name: 'Gemini 3.5 Flash Lite',
            provider: 'google',
            api: 'google-generative-ai',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
            reasoning: true,
            input: ['text', 'image'],
            contextWindow: 1048576,
            maxTokens: 65536,
            thinkingLevelMap: { off: null },
          },
          {
            id: 'gemini-3.8-flash',
            name: 'Gemini 3.8 Flash',
            provider: 'google',
            api: 'google-generative-ai',
            reasoning: true,
            thinkingLevelMap: { off: null },
          },
          {
            id: 'gemini-3.1-pro-preview',
            name: 'Gemini 3.1 Pro Preview',
            provider: 'google',
            api: 'google-generative-ai',
            reasoning: true,
            thinkingLevelMap: { off: null, minimal: null, low: 'LOW', medium: null, high: 'HIGH' },
          },
          {
            id: 'gemini-2.5-flash',
            name: 'Gemini 2.5 Flash',
            provider: 'google',
            api: 'google-generative-ai',
            reasoning: true,
          },
          {
            id: 'deep-research-preview-04-2026',
            name: 'Deep Research',
            provider: 'google',
            api: 'google-generative-ai',
            reasoning: true,
          },
          {
            id: 'gemma-4-31b-it',
            name: 'Gemma 4 31B IT',
            provider: 'google',
            api: 'google-generative-ai',
            reasoning: true,
            thinkingLevelMap: { off: null, minimal: 'MINIMAL', low: null, medium: null, high: 'HIGH' },
          },
        ]),
      },
      claudeService: { isAvailable: vi.fn().mockResolvedValue(false) },
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false) },
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) },
    } as unknown as Parameters<typeof createModelsRoutes>[0]);
    const res = createMockRes();

    await routes.handleListModels(
      createMockReq(undefined, 'GET', '/api/v1/models?runtime=pi'),
      res,
    );

    expect(res.statusCode).toBe(200);
    const pi = JSON.parse(res.body).models.pi;
    const byId = (id: string) => pi.find((model: { id: string }) => model.id === id);
    expect(byId('gemini-3.5-flash-lite')).toMatchObject({
      selector: 'google/gemini-3.5-flash-lite',
      provider: 'google',
      thinkingLevels: ['minimal', 'low', 'medium', 'high'],
    });
    expect(byId('gemini-3.8-flash')).toMatchObject({
      selector: 'google/gemini-3.8-flash',
      thinkingLevels: ['minimal', 'low', 'medium', 'high'],
    });
    expect(byId('gemini-3.1-pro-preview')).toMatchObject({ thinkingLevels: ['low', 'high'] });
    expect(byId('gemini-2.5-flash')).toMatchObject({
      thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high'],
    });
    expect(byId('deep-research-preview-04-2026')).toMatchObject({
      thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high'],
    });
    expect(byId('gemma-4-31b-it')).toMatchObject({ thinkingLevels: ['minimal', 'high'] });
  });

  it('advertises the full discovered Command Code catalogue with runnable status', async () => {
    const routes = createModelsRoutes({
      piService: { getAvailableModels: vi.fn().mockResolvedValue([]) } as any,
      claudeService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      commandCodeService: {
        isEnabled: vi.fn().mockReturnValue(true),
        isAvailable: vi.fn().mockReturnValue(true),
        getModels: vi.fn().mockReturnValue([
          { id: 'qwen/qwen3.8-max', displayName: 'Qwen 3.8 Max', provider: 'command-code', reasoning: true, effortLevels: ['low', 'medium', 'xhigh'], defaultEffort: 'medium' },
          { id: 'meta/muse-spark-1.2-contributor', displayName: 'Muse Spark 1.2 Contributor', provider: 'command-code', reasoning: true, effortLevels: [] },
          { id: 'deepseek/deepseek-v4-pro', displayName: 'DeepSeek V4 Pro', provider: 'command-code', reasoning: true, effortLevels: ['high', 'max'] },
        ]),
      } as any,
    });
    const res = createMockRes();

    await routes.handleListModels(createMockReq(undefined, 'GET', '/api/v1/models?runtime=commandcode'), res);

    expect(JSON.parse(res.body).models.commandcode).toEqual([
      expect.objectContaining({ id: 'qwen/qwen3.8-max', effortLevels: ['low', 'medium', 'xhigh'] }),
      expect.objectContaining({ id: 'meta/muse-spark-1.2-contributor', effortLevels: [] }),
      expect.objectContaining({ id: 'deepseek/deepseek-v4-pro', effortLevels: ['high', 'max'] }),
    ]);
    expect(JSON.parse(res.body).catalogueMetadata).toBeUndefined();
  });

  it('keeps the full discovered Command Code catalogue visible when the narrow execution gate is unavailable', async () => {
    const routes = createModelsRoutes({
      piService: { getAvailableModels: vi.fn().mockResolvedValue([]) } as any,
      claudeService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      commandCodeService: {
        isEnabled: vi.fn().mockReturnValue(true),
        isAvailable: vi.fn().mockReturnValue(false),
        getModels: vi.fn().mockReturnValue([
          { id: 'qwen/qwen3.8-max', displayName: 'Qwen 3.8 Max', provider: 'command-code', reasoning: true, effortLevels: ['low', 'medium', 'xhigh'], defaultEffort: 'medium' },
          { id: 'meta/muse-spark-1.2-contributor', displayName: 'Muse Spark 1.2 Contributor', provider: 'command-code', reasoning: true, effortLevels: [] },
          { id: 'google/gemini-3.7-flash', displayName: 'Gemini 3.7 Flash', provider: 'command-code', reasoning: true, effortLevels: [] },
        ]),
      } as any,
    });
    const res = createMockRes();

    await routes.handleListModels(createMockReq(undefined, 'GET', '/api/v1/models?runtime=commandcode'), res);

    expect(JSON.parse(res.body).models.commandcode).toHaveLength(3);
    expect(JSON.parse(res.body).models.commandcode[2]).toMatchObject({ id: 'google/gemini-3.7-flash', effortLevels: [] });
  });

  it('does not expose Command Code catalogue entries while the runtime is disabled', async () => {
    const routes = createModelsRoutes({
      piService: { getAvailableModels: vi.fn().mockResolvedValue([]) } as any,
      claudeService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      commandCodeService: {
        isEnabled: vi.fn().mockReturnValue(false),
        getModels: vi.fn().mockReturnValue([{ id: 'qwen/qwen3.8-max', provider: 'command-code', effortLevels: ['low', 'medium', 'xhigh'] }]),
      } as any,
    });
    const res = createMockRes();

    await routes.handleListModels(createMockReq(undefined, 'GET', '/api/v1/models?runtime=commandcode'), res);

    expect(JSON.parse(res.body).models.commandcode).toEqual([]);
    expect(JSON.parse(res.body).catalogueMetadata).toBeUndefined();
  });

  it('publishes Command Code model-specific native effort capabilities', async () => {
    const routes = createModelsRoutes({
      piService: { getAvailableModels: vi.fn().mockResolvedValue([]) } as any,
      claudeService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      commandCodeService: {
        isEnabled: vi.fn().mockReturnValue(true),
        isAvailable: vi.fn().mockReturnValue(true),
        getModels: vi.fn().mockReturnValue([
          {
            id: 'qwen/qwen3.8-max', displayName: 'Qwen 3.8 Max', provider: 'command-code', reasoning: true,
            effortLevels: ['low', 'medium', 'xhigh'], defaultEffort: 'medium',
          },
          {
            id: 'meta/muse-spark-1.2-contributor', displayName: 'Muse Spark 1.2 Contributor', provider: 'command-code', reasoning: true,
            effortLevels: [],
          },
        ]),
      } as any,
    });
    const res = createMockRes();

    await routes.handleListModels(
      createMockReq(undefined, 'GET', '/api/v1/models?runtime=commandcode'),
      res,
    );

    expect(JSON.parse(res.body).models.commandcode).toEqual([
      expect.objectContaining({ id: 'qwen/qwen3.8-max', effortLevels: ['low', 'medium', 'xhigh'], defaultEffort: 'medium' }),
      expect.objectContaining({ id: 'meta/muse-spark-1.2-contributor', effortLevels: [] }),
    ]);
  });

  it('publishes Claude model-specific thinking levels including max where supported', async () => {
    const routes = createModelsRoutes({
      piService: { getAvailableModels: vi.fn().mockResolvedValue([]) } as any,
      claudeService: {
        isAvailable: vi.fn().mockResolvedValue(true),
        getProfiles: vi.fn().mockReturnValue([
          { id: 'sonnet-sdk', label: 'Sonnet SDK', backend: 'sdk-subscription', model: 'sonnet' },
          {
            id: 'native-sonnet',
            label: 'Native Sonnet',
            backend: 'sdk-subscription',
            model: 'claude-sonnet-4-20250514',
          },
          {
            id: 'native-haiku',
            label: 'Native Haiku',
            backend: 'sdk-subscription',
            model: 'haiku',
          },
        ]),
      } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
    });
    const res = createMockRes();

    await routes.handleListModels(
      createMockReq(undefined, 'GET', '/api/v1/models?runtime=claude'),
      res,
    );

    expect(res.statusCode).toBe(200);
    const models = JSON.parse(res.body).models.claude;
    expect(models.find((model: any) => model.id === 'sonnet')).toMatchObject({
      reasoning: true,
      thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    });
    expect(models.find((model: any) => model.id === 'profile:native-haiku')).toMatchObject({
      reasoning: true,
      thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'],
    });
    expect(models.find((model: any) => model.id === 'profile:native-sonnet').thinkingLevels).toContain('max');
    expect(models.find((model: any) => model.id === 'profile:native-haiku').thinkingLevels).not.toContain('max');
  });
});

describe('createModelsRoutes — Claude SDK-only policy (contract 1.46.0)', () => {
  it('lists only SDK-backed Claude profiles and only aliases that resolve to an SDK profile; every Claude entry is provider anthropic (contract 1.72.0)', async () => {
    const routes = createModelsRoutes({
      piService: { getAvailableModels: vi.fn().mockResolvedValue([]) } as any,
      claudeService: {
        isAvailable: vi.fn().mockResolvedValue(true),
        getProfiles: vi.fn().mockReturnValue([
          { id: 'sonnet-sdk', label: 'Sonnet SDK', backend: 'sdk-subscription', model: 'sonnet' },
          { id: 'opus-sdk', label: 'Opus SDK', backend: 'sdk-subscription', model: 'opus' },
          { id: 'sonnet-direct', label: 'Sonnet direct', backend: 'cli-direct', model: 'sonnet' },
          { id: 'haiku-direct', label: 'Haiku direct', backend: 'cli-direct', model: 'haiku' },
          { id: 'opus-channel', label: 'Opus channel', backend: 'channel', model: 'opus' },
        ]),
      } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
    });
    const res = createMockRes();

    await routes.handleListModels(createMockReq(undefined, 'GET', '/api/v1/models?runtime=claude'), res);

    const claude = JSON.parse(res.body).models.claude;
    const ids = claude.map((model: any) => model.id);
    expect(ids).toEqual(['sonnet', 'opus', 'claude-sonnet-5-5', 'claude-opus-5-5', 'profile:sonnet-sdk', 'profile:opus-sdk']);
    // GLM/Z.ai Claude profiles are retired (contract 1.72.0): a Claude entry is
    // never advertised under any other provider, whatever the profile object carries.
    for (const model of claude) expect(model.provider, model.id).toBe('anthropic');
  });
});

describe('createModelsRoutes — handleRefreshModels', () => {
  const sampleResult = {
    available: true,
    cacheWarmed: true,
    recycled: true,
    recycleDeferred: false,
    runningSessions: 0,
    providerCount: 3,
    modelCount: 350,
    diff: { addedModels: ['kilo/new'], removedModels: [], addedProviders: [], removedProviders: [], changed: true },
    snapshotPath: '/home/user/.pi-web-ui/opencode-model-snapshot.json',
    generatedAt: '2026-01-01T00:00:00.000Z',
  };

  it('returns 503 when OpenCode is unavailable', async () => {
    const refreshModels = vi.fn();
    const routes = createModelsRoutes(makeDeps({ isAvailable: vi.fn().mockResolvedValue(false), refreshModels }));
    const res = createMockRes();

    await routes.handleRefreshModels(createMockReq(), res);

    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body).code).toBe('OPENCODE_UNAVAILABLE');
    expect(refreshModels).not.toHaveBeenCalled();
  });

  it('returns 503 OPENCODE_UNAVAILABLE and does NOT spawn when OpenCode is disabled', async () => {
    // The no-spawn-when-disabled guarantee: refreshModels -> warmModelCache
    // would execFile('opencode'); the isEnabled guard must reject before that.
    const refreshModels = vi.fn();
    const routes = createModelsRoutes(makeDeps({ isEnabled: vi.fn().mockReturnValue(false), refreshModels }));
    const res = createMockRes();

    await routes.handleRefreshModels(createMockReq(), res);

    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body).code).toBe('OPENCODE_UNAVAILABLE');
    expect(refreshModels).not.toHaveBeenCalled();
  });

  it('returns the refresh result and forwards body options', async () => {
    const refreshModels = vi.fn().mockResolvedValue(sampleResult);
    const routes = createModelsRoutes(makeDeps({ refreshModels }));
    const res = createMockRes();

    await routes.handleRefreshModels(createMockReq({ warmCache: false, recycle: true }), res);

    expect(res.statusCode).toBe(200);
    expect(refreshModels).toHaveBeenCalledWith({ warmCache: false, recycle: true });
    expect(JSON.parse(res.body)).toMatchObject({ providerCount: 3, diff: { addedModels: ['kilo/new'] } });
  });

  it('defaults missing body options to undefined (server picks defaults)', async () => {
    const refreshModels = vi.fn().mockResolvedValue(sampleResult);
    const routes = createModelsRoutes(makeDeps({ refreshModels }));
    const res = createMockRes();

    await routes.handleRefreshModels(createMockReq(), res);

    expect(refreshModels).toHaveBeenCalledWith({ warmCache: undefined, recycle: undefined });
  });

  it('returns 500 when the refresh throws', async () => {
    const refreshModels = vi.fn().mockRejectedValue(new Error('boom'));
    const routes = createModelsRoutes(makeDeps({ refreshModels }));
    const res = createMockRes();

    await routes.handleRefreshModels(createMockReq(), res);

    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body).code).toBe('INTERNAL_ERROR');
  });
});

describe('createModelsRoutes — handleRefreshModels (runtime=pi)', () => {
  const piResult = {
    available: true,
    cacheWarmed: true,
    registered: true,
    recycled: false,
    recycleDeferred: false,
    runningSessions: 0,
    providerCount: 1,
    modelCount: 300,
    diff: { addedModels: ['openrouter/a/b'], removedModels: [], addedProviders: [], removedProviders: [], changed: true },
    snapshotPath: '/home/user/.pi-web-ui/pi-openrouter-model-snapshot.json',
    generatedAt: '2026-01-01T00:00:00.000Z',
  };

  function makePiDeps(refreshOpenRouterModels: ReturnType<typeof vi.fn>) {
    return {
      piService: { getAvailableModels: vi.fn().mockResolvedValue([]), refreshOpenRouterModels },
      claudeService: { isAvailable: vi.fn().mockResolvedValue(false) },
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) },
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(true), refreshModels: vi.fn() },
    } as any;
  }

  it('dispatches to piService.refreshOpenRouterModels when runtime=pi in body', async () => {
    const refreshOpenRouterModels = vi.fn().mockResolvedValue(piResult);
    const routes = createModelsRoutes(makePiDeps(refreshOpenRouterModels));
    const res = createMockRes();

    await routes.handleRefreshModels(createMockReq({ runtime: 'pi' }), res);

    expect(res.statusCode).toBe(200);
    expect(refreshOpenRouterModels).toHaveBeenCalledTimes(1);
    expect(JSON.parse(res.body)).toMatchObject({ runtime: 'pi', modelCount: 300 });
  });

  it('dispatches to piService when runtime=pi in the query string', async () => {
    const refreshOpenRouterModels = vi.fn().mockResolvedValue(piResult);
    const routes = createModelsRoutes(makePiDeps(refreshOpenRouterModels));
    const res = createMockRes();
    const req = createMockReq({});
    req.url = '/api/v1/models/refresh?runtime=pi';

    await routes.handleRefreshModels(req, res);

    expect(res.statusCode).toBe(200);
    expect(refreshOpenRouterModels).toHaveBeenCalledTimes(1);
  });

  it('returns 500 when the pi refresh throws', async () => {
    const refreshOpenRouterModels = vi.fn().mockRejectedValue(new Error('fetch failed'));
    const routes = createModelsRoutes(makePiDeps(refreshOpenRouterModels));
    const res = createMockRes();

    await routes.handleRefreshModels(createMockReq({ runtime: 'pi' }), res);

    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body).code).toBe('INTERNAL_ERROR');
  });
});

describe('createModelsRoutes — selector field (contract 1.26.0, round-2 defect 2)', () => {
  it('exposes a copyable selector on every Pi entry equal to what POST /sessions accepts', async () => {
    const routes = createModelsRoutes({
      piService: {
        getAvailableModels: vi.fn().mockResolvedValue([
          { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', provider: 'openai-codex' },
        ]),
      } as any,
      claudeService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
    });
    const res = createMockRes();

    await routes.handleListModels(createMockReq(undefined, 'GET', '/api/v1/models?runtime=pi'), res);

    expect(res.statusCode).toBe(200);
    const entry = JSON.parse(res.body).models.pi[0];
    expect(entry.selector).toBe('openai-codex/gpt-5.6-sol');
  });

  it('exposes selectors across every runtime section', async () => {
    const routes = createModelsRoutes({
      piService: {
        getAvailableModels: vi.fn().mockResolvedValue([
          { id: 'glm-5.3', name: 'GLM-5.3', provider: 'zai' },
        ]),
      } as any,
      claudeService: {
        isAvailable: vi.fn().mockResolvedValue(true),
        getProfiles: vi.fn(() => [
          { id: 'claude-opus-sdk-subscription', label: 'Opus SDK', model: 'opus', backend: 'sdk-subscription', maxConcurrent: 3 },
          { id: 'claude-sonnet-sdk-subscription', label: 'Sonnet SDK', model: 'sonnet', backend: 'sdk-subscription', maxConcurrent: 8 },
        ]),
      } as any,
      opencodeService: {
        isAvailable: vi.fn().mockResolvedValue(true),
        isEnabled: vi.fn(() => true),
        getAvailableModels: vi.fn().mockResolvedValue([
          { id: 'kimi-k2.5', name: 'Kimi K2.5', provider: 'moonshotai' },
        ]),
      } as any,
      antigravityService: {
        isAvailable: vi.fn().mockResolvedValue(true),
        getAvailableModels: vi.fn().mockResolvedValue([
          { id: 'gemini-3.8-flash-low', selector: 'gemini-3.8-flash-low', name: 'Gemini 3.8 Flash (Low)', provider: 'antigravity', thinkingLevels: ['low', 'medium', 'high'] },
          { id: 'claude-sonnet-5-5-medium', selector: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)', provider: 'antigravity', thinkingLevels: ['low', 'medium', 'high'] },
        ]),
      } as any,
      commandCodeService: {
        init: vi.fn(),
        isEnabled: vi.fn(() => true),
        isAvailable: vi.fn(() => true),
        getModels: vi.fn().mockReturnValue([
          { id: 'deepseek/deepseek-v4-pro', displayName: 'DeepSeek V4 Pro', provider: 'command-code', reasoning: true, effortLevels: ['high'] },
        ]),
      } as any,
    });
    const res = createMockRes();

    await routes.handleListModels(createMockReq(undefined, 'GET', '/api/v1/models'), res);

    expect(res.statusCode).toBe(200);
    const models = JSON.parse(res.body).models;
    expect(models.pi[0].selector).toBe('zai/glm-5.3');
    expect(models.claude.find((m: any) => m.id === 'sonnet').selector).toBe('sonnet');
    const profileEntry = models.claude.find((m: any) => m.id === 'profile:claude-opus-sdk-subscription');
    expect(profileEntry.selector).toBe('profile:claude-opus-sdk-subscription');
    expect(profileEntry.provider).toBe('anthropic');
    // Contract 1.61.0: each profile entry advertises its concurrency cap.
    expect(profileEntry.maxConcurrent).toBe(3);
    expect(models.claude.find((m: any) => m.id === 'profile:claude-sonnet-sdk-subscription').maxConcurrent).toBe(8);
    expect(models.opencode[0].selector).toBe('moonshotai/kimi-k2.5');
    expect(models.antigravity[0].selector).toBe('gemini-3.8-flash-low');
    expect(models.antigravity[0].thinkingLevels).toEqual(['low', 'medium', 'high']);
    expect(models.antigravity[1].thinkingLevels).toEqual(['low', 'medium', 'high']);
    expect(models.commandcode[0].selector).toBe('deepseek/deepseek-v4-pro');
  });
});

// The devin projection sits behind the runtime gate (`config.devinEnabled`,
// read from env at import time). Unit tests must not depend on the ambient
// DEVIN_ENABLED, so pin it true for this file while keeping every other
// config field real (importOriginal).
vi.mock('../../../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/config.js')>();
  return { config: { ...actual.config, devinEnabled: true } };
});

describe('createModelsRoutes — devin catalogue carries family grouping (lane D3)', () => {
  it('each devin entry gains additive family/familyName from the service catalogue', async () => {
    const devinService = {
      isAvailable: vi.fn().mockResolvedValue(true),
      getAvailableModels: vi.fn().mockResolvedValue([
        { id: 'swe-2-flash-medium', selector: 'swe-2-flash-medium', name: 'SWE-2 Flash Medium', provider: 'devin', thinkingLevels: ['medium', 'high', 'max'], pricing: { free: true, raw: 'Free' }, family: 'swe-2-flash', familyName: 'SWE-2 Flash' },
        { id: 'kimi-k2-6', selector: 'kimi-k2-6', name: 'Kimi K2.6', provider: 'devin', thinkingLevels: [], pricing: { free: false, raw: '$1' }, family: 'kimi-k2-6', familyName: 'Kimi K2.6' },
      ]),
    };
    const { createModelsRoutes } = await import('../../../src/internal-api/routes/models.js');
    const routes = createModelsRoutes({
      piService: { getAvailableModels: vi.fn().mockResolvedValue([]) },
      claudeService: { isAvailable: vi.fn().mockResolvedValue(false) },
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) },
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false), isEnabled: vi.fn().mockReturnValue(false) },
      devinService,
    } as any);
    const res = createMockRes();
    const req = (() => {
      const payload = [Buffer.from('')];
      const r = Readable.from(payload) as unknown as IncomingMessage;
      r.url = '/api/v1/models?runtime=devin';
      r.method = 'GET';
      r.headers = {};
      return r;
    })();
    await (routes as any).handleListModels(req, res);
    const body = JSON.parse(res.body) as { models: { devin: Array<Record<string, unknown>> } };
    expect(body.models.devin).toHaveLength(2);
    expect(body.models.devin[0]).toMatchObject({ id: 'swe-2-flash-medium', family: 'swe-2-flash', familyName: 'SWE-2 Flash' });
    expect(body.models.devin[1]).toMatchObject({ id: 'kimi-k2-6', family: 'kimi-k2-6', familyName: 'Kimi K2.6' });
  });
});
