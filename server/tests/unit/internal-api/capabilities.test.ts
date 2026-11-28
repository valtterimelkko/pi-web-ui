import { describe, it, expect, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'http';
import { Writable } from 'stream';
import { createCapabilitiesRoutes, type CapabilitiesRoutesDeps } from '../../../src/internal-api/routes/capabilities.js';
import { INTERNAL_API_CONTRACT_VERSION } from '../../../src/internal-api/types.js';

function createMockReq(url = '/api/v1/capabilities'): IncomingMessage {
  return {
    url,
    method: 'GET',
    headers: {},
  } as unknown as IncomingMessage;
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

describe('createCapabilitiesRoutes', () => {
  it('reports channel-backed Claude features and unavailable OpenCode', async () => {
    const routes = createCapabilitiesRoutes({
      claudeService: {
        isAvailable: vi.fn().mockResolvedValue(true),
        getBackendMode: vi.fn().mockResolvedValue('channel'),
        getProfiles: vi.fn().mockReturnValue([]),
      } as unknown as CapabilitiesRoutesDeps['claudeService'],
      opencodeService: {
        isAvailable: vi.fn().mockResolvedValue(false),
        isEnabled: vi.fn().mockReturnValue(true),
      } as unknown as CapabilitiesRoutesDeps['opencodeService'],
      antigravityService: {
        isAvailable: vi.fn().mockResolvedValue(false),
      } as unknown as CapabilitiesRoutesDeps['antigravityService'],
      blockedPiProviders: ['openai', 'openrouter'],
    });

    const req = createMockReq();
    const res = createMockRes();

    await routes.handleGetCapabilities(req, res);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      status: 'ok',
      contract: {
        name: 'pi-web-ui-internal-api',
        majorVersion: 'v1',
        contractVersion: INTERNAL_API_CONTRACT_VERSION,
      },
      features: {
        // Contract 1.34.0: child-orchestration surfacing (background subagents,
        // Internal-API children, watch lifecycle) advertised for automation clients.
        childSurfacing: true,
        childSurfacingEvents: [
          'background_child_state',
          'child_dispatched',
          'child_turn_ended',
          'watch_registered',
          'watch_fired',
        ],
        childParentHeader: 'X-Parent-Session',
        watchGenerationPreconditions: { generationField: 'generation', registerField: 'expectedGeneration', deleteBodyField: 'expectedGeneration' },
        retentionLeases: true,
        durableRetention: true,
        residentRetention: true,
        executionAdmission: true,
        runLivenessEvidence: true,
        sessionRecoveryEvidence: true,
        supportsEventPayloadBudget: true,
        capacityEndpoint: '/api/v1/capacity',
        piProviderPolicy: {
          blockedProviders: ['openai', 'openrouter'],
        },
        claudeBackendPolicy: { allowedBackends: ['sdk-subscription'] },
        // Contract 1.47.0: four additive orchestration capabilities.
        sessionEnvIdentity: {
          variables: {
            sessionId: 'PI_WEB_UI_SESSION_ID',
            origin: 'PI_WEB_UI_SESSION_ORIGIN',
            parentSessionId: 'PI_WEB_UI_PARENT_SESSION_ID',
          },
          runtimes: ['claude', 'antigravity', 'commandcode'],
        },
        runReceiptFinalText: { field: 'finalText', truncatedField: 'finalTextTruncated', maxChars: 4096 },
        watchDeadlineCondition: { conditionType: 'deadline', field: 'afterSeconds', minSeconds: 1, maxSeconds: 86400 },
        watchFireIfSettled: { registerField: 'fireIfSettled', eventTypes: ['agent_end', 'goal_end'] },
        sessionAgentOsCapture: { createField: 'agentOsCapture', values: ['enabled', 'disabled'], env: 'PI_WEB_UI_AGENT_OS_CAPTURE' },
      },
      runtimes: {
        pi: {
          available: true,
          supportsFollowUp: true,
          followUpSemantics: 'queue_while_busy',
          supportsSteer: true,
          supportsSteerWhileBusy: true,
          supportsThinkingLevel: true,
          supportsGoal: true,
          goalControls: ['start', 'pause', 'resume', 'clear'],
        },
        claude: {
          available: true,
          backendMode: 'channel',
          supportsFollowUp: true,
          followUpSemantics: 'new_turn',
          supportsSteer: false,
          supportsSteerWhileBusy: false,
          supportsHeartbeat: true,
          supportsApprovals: true,
          supportsThinkingLevel: true,
        },
        opencode: {
          available: false,
          followUpSemantics: 'new_turn',
          supportsApprovals: true,
        },
      },
    });
  });

  /* eslint-disable @typescript-eslint/no-explicit-any -- focused service doubles expose only capability methods */
  it('27b. antigravity stream-json mode: queue_while_busy follow-ups, thinking levels, no synthetic heartbeat', async () => {
    const routes = createCapabilitiesRoutes({
      claudeService: { isAvailable: vi.fn().mockResolvedValue(false), getBackendMode: vi.fn().mockResolvedValue('sdk'), getProfiles: vi.fn().mockReturnValue([]) } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false), isEnabled: vi.fn().mockReturnValue(true) } as any,
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(true), getBackendMode: vi.fn().mockReturnValue('stream-json') } as any,
    });
    const res = createMockRes();
    await routes.handleGetCapabilities(createMockReq(), res);
    const runtimes = JSON.parse(res.body).runtimes;
    expect(runtimes.antigravity).toMatchObject({
      backendMode: 'stream-json',
      supportsFollowUp: true,
      followUpSemantics: 'queue_while_busy',
      supportsSteer: false,
      supportsThinkingLevel: true,
      supportsHeartbeat: false,
      // Contract 1.38.0: server-side goal manager (queueing is the transport).
      supportsGoal: true,
      goalControls: ['start', 'pause', 'resume', 'clear'],
    });
    expect(runtimes.pi.supportsGoal).toBe(true);
  });

  it('27c. contract 1.68.0: devin advertises the server-owned goal function', async () => {
    const routes = createCapabilitiesRoutes({
      claudeService: { isAvailable: vi.fn().mockResolvedValue(false), getBackendMode: vi.fn().mockResolvedValue('sdk'), getProfiles: vi.fn().mockReturnValue([]) } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false), isEnabled: vi.fn().mockReturnValue(false) } as any,
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      devinService: { isAvailable: vi.fn().mockResolvedValue(true), getBackendMode: vi.fn().mockReturnValue('acp') } as any,
    } as any);
    const res = createMockRes();
    await routes.handleGetCapabilities(createMockReq(), res);
    const runtimes = JSON.parse(res.body).runtimes;
    expect(runtimes.devin).toMatchObject({
      backendMode: 'acp',
      supportsGoal: true,
      goalControls: ['start', 'pause', 'resume', 'clear'],
    });
  });

  it('27. reports structured interactive-question support only for the Claude SDK backend', async () => {
    const routes = createCapabilitiesRoutes({
      claudeService: {
        isAvailable: vi.fn().mockResolvedValue(true),
        getBackendMode: vi.fn().mockResolvedValue('sdk'),
        getProfiles: vi.fn().mockReturnValue([]),
      } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(true), isEnabled: vi.fn().mockReturnValue(true) } as any,
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(true) } as any,
    });
    const res = createMockRes();
    await routes.handleGetCapabilities(createMockReq(), res);
    const runtimes = JSON.parse(res.body).runtimes;
    expect(runtimes.claude).toMatchObject({
      followUpSemantics: 'new_turn',
      supportsInteractiveQuestions: true,
      supportsStructuredQuestionResponse: true,
    });
    expect(runtimes.pi.supportsInteractiveQuestions).toBe(false);
    expect(runtimes.opencode.supportsStructuredQuestionResponse).toBe(false);
    expect(runtimes.antigravity.followUpSemantics).toBe('new_turn');
  });
  /* eslint-enable @typescript-eslint/no-explicit-any */

  it('initializes Command Code before projecting its catalogue and effort capabilities', async () => {
    const init = vi.fn().mockResolvedValue(undefined);
    const routes = createCapabilitiesRoutes({
      claudeService: { isAvailable: vi.fn().mockResolvedValue(false), getBackendMode: vi.fn().mockResolvedValue('direct'), getProfiles: vi.fn().mockReturnValue([]) } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false), isEnabled: vi.fn().mockReturnValue(true) } as any,
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      commandCodeService: {
        init,
        isEnabled: vi.fn().mockReturnValue(true),
        isShadowEnabled: vi.fn().mockReturnValue(true),
        isAvailable: vi.fn().mockReturnValue(true),
        getEffortCapabilities: vi.fn().mockReturnValue({}),
        getModels: vi.fn().mockReturnValue([]),
      } as any,
    });
    await routes.handleGetCapabilities(createMockReq(), createMockRes());
    expect(init).toHaveBeenCalledOnce();
  });

  it('advertises native effort support per Command Code model without enabling generic thinking levels', async () => {
    const routes = createCapabilitiesRoutes({
      claudeService: {
        isAvailable: vi.fn().mockResolvedValue(false),
        getBackendMode: vi.fn().mockResolvedValue('direct'),
        getProfiles: vi.fn().mockReturnValue([]),
      } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false), isEnabled: vi.fn().mockReturnValue(true) } as any,
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      commandCodeService: {
        isEnabled: vi.fn().mockReturnValue(true),
        isAvailable: vi.fn().mockReturnValue(true),
        getModels: vi.fn().mockReturnValue([
          { id: 'qwen/qwen3.8-max', displayName: 'Qwen 3.8 Max', provider: 'command-code', reasoning: true, effortLevels: ['low', 'medium', 'xhigh'], defaultEffort: 'medium' },
          { id: 'meta/muse-spark-1.2-contributor', displayName: 'Muse Spark 1.2 Contributor', provider: 'command-code', reasoning: true, effortLevels: [] },
        ]),
      } as any,
    });
    const res = createMockRes();
    await routes.handleGetCapabilities(createMockReq(), res);
    expect(JSON.parse(res.body).runtimes.commandcode).toMatchObject({
      supportsThinkingLevel: false,
      supportsEffort: true,
      effortCapabilities: {
        'qwen/qwen3.8-max': { supportsEffort: true, effortLevels: ['low', 'medium', 'xhigh'], defaultEffort: 'medium' },
      },
    });
  });

  it('exposes claudeModel on every claudeProfiles entry so the documented selection predicate is satisfiable (contract 1.25.0), always under provider anthropic (1.72.0)', async () => {
    const routes = createCapabilitiesRoutes({
      claudeService: {
        isAvailable: vi.fn().mockResolvedValue(true),
        getBackendMode: vi.fn().mockResolvedValue('sdk'),
        getProfiles: vi.fn().mockReturnValue([
          { id: 'claude-opus-sdk-subscription', label: 'Claude Opus \u2014 SDK', backend: 'sdk-subscription', launcherType: 'native-env', model: 'opus', enabled: true, baseUrl: 'https://api.z.ai/api/anthropic' },
          { id: 'claude-sonnet-sdk-subscription', label: 'Claude Sonnet \u2014 SDK subscription', backend: 'sdk-subscription', launcherType: 'native-env', model: 'sonnet', enabled: true },
        ]),
      } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false), isEnabled: vi.fn().mockReturnValue(true) } as any,
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
    });
    const res = createMockRes();
    await routes.handleGetCapabilities(createMockReq(), res);
    const body = JSON.parse(res.body);
    expect(body.claudeProfiles).toHaveLength(2);
    const byModel = new Map(body.claudeProfiles.map((p: any) => [p.id, p]));
    expect(byModel.get('claude-opus-sdk-subscription').claudeModel).toBe('opus');
    expect(byModel.get('claude-opus-sdk-subscription').model).toBe('opus');
    expect(byModel.get('claude-sonnet-sdk-subscription').claudeModel).toBe('sonnet');
    expect(byModel.get('claude-sonnet-sdk-subscription').model).toBe('sonnet');
    // GLM/Z.ai Claude profiles are retired: a profile never advertises another provider.
    for (const profile of body.claudeProfiles) expect(profile.provider).toBe('anthropic');
  });

  it('publishes the full Command Code model projection alongside effort evidence', async () => {
    const routes = createCapabilitiesRoutes({
      claudeService: { isAvailable: vi.fn().mockResolvedValue(false), getBackendMode: vi.fn().mockResolvedValue('direct'), getProfiles: vi.fn().mockReturnValue([]) } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false), isEnabled: vi.fn().mockReturnValue(true) } as any,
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
    await routes.handleGetCapabilities(createMockReq(), res);
    expect(JSON.parse(res.body).runtimes.commandcode.modelCatalogue).toEqual([
      { id: 'qwen/qwen3.8-max' },
      { id: 'meta/muse-spark-1.2-contributor' },
      { id: 'deepseek/deepseek-v4-pro' },
    ]);
  });

  it('keeps effort capability evidence derived from the model projection', async () => {
    const routes = createCapabilitiesRoutes({
      claudeService: { isAvailable: vi.fn().mockResolvedValue(false), getBackendMode: vi.fn().mockResolvedValue('direct'), getProfiles: vi.fn().mockReturnValue([]) } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false), isEnabled: vi.fn().mockReturnValue(true) } as any,
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      commandCodeService: {
        isEnabled: vi.fn().mockReturnValue(true),
        isAvailable: vi.fn().mockReturnValue(true),
        getModels: vi.fn().mockReturnValue([
          { id: 'qwen/qwen3.8-max', displayName: 'Qwen 3.8 Max', provider: 'command-code', reasoning: true, effortLevels: ['low', 'medium', 'xhigh'], defaultEffort: 'medium' },
          { id: 'deepseek/deepseek-v4-pro', displayName: 'DeepSeek V4 Pro', provider: 'command-code', reasoning: true, effortLevels: ['high', 'max'] },
        ]),
      } as any,
    });
    const res = createMockRes();
    await routes.handleGetCapabilities(createMockReq(), res);
    expect(JSON.parse(res.body).runtimes.commandcode.effortCapabilities).toEqual(expect.objectContaining({
      'deepseek/deepseek-v4-pro': expect.objectContaining({ effortLevels: ['high', 'max'] }),
    }));
  });

  it('advertises nothing for a disabled Command Code runtime', async () => {
    const routes = createCapabilitiesRoutes({
      claudeService: { isAvailable: vi.fn().mockResolvedValue(false), getBackendMode: vi.fn().mockResolvedValue('direct'), getProfiles: vi.fn().mockReturnValue([]) } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false), isEnabled: vi.fn().mockReturnValue(true) } as any,
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) } as any,
      commandCodeService: {
        isEnabled: vi.fn().mockReturnValue(false),
        isAvailable: vi.fn().mockReturnValue(true),
        getModels: vi.fn().mockReturnValue([{ id: 'qwen/qwen3.8-max', displayName: 'Qwen 3.8 Max', provider: 'command-code', reasoning: true, effortLevels: ['low', 'medium', 'xhigh'] }]),
      } as any,
    });
    const res = createMockRes();
    await routes.handleGetCapabilities(createMockReq(), res);
    const runtime = JSON.parse(res.body).runtimes.commandcode;
    expect(runtime.enabled).toBe(false);
    expect(runtime.available).toBe(false);
    expect(runtime.modelCatalogue).toEqual([]);
    expect(runtime.effortCapabilities).toEqual({});
  });

  it('downgrades Claude-specific capability flags in direct mode', async () => {
    const routes = createCapabilitiesRoutes({
      claudeService: {
        isAvailable: vi.fn().mockResolvedValue(true),
        getBackendMode: vi.fn().mockResolvedValue('direct'),
        getProfiles: vi.fn().mockReturnValue([]),
      } as any,
      opencodeService: {
        isAvailable: vi.fn().mockResolvedValue(true),
        isEnabled: vi.fn().mockReturnValue(true),
      } as any,
      antigravityService: {
        isAvailable: vi.fn().mockResolvedValue(true),
      } as any,
    });

    const req = createMockReq();
    const res = createMockRes();

    await routes.handleGetCapabilities(req, res);

    const body = JSON.parse(res.body);
    expect(body.runtimes.claude).toMatchObject({
      backendMode: 'direct',
      supportsHeartbeat: false,
      supportsApprovals: false,
      supportsReplayHistory: true,
    });
    // Contract 1.29.0: mid-run steer exists only on the SDK backend.
    expect(body.runtimes.claude.supportsSteer).toBe(false);
    expect(body.runtimes.claude.supportsSteerWhileBusy).toBe(false);
    expect(body.runtimes.opencode).toMatchObject({
      available: true,
      supportsFollowUp: true,
      supportsModelSwitch: true,
    });
  });

  it('advertises Claude mid-run steer only on the SDK backend (contract 1.29.0)', async () => {
    const sdkRoutes = createCapabilitiesRoutes({
      claudeService: {
        isAvailable: vi.fn().mockResolvedValue(true),
        getBackendMode: vi.fn().mockResolvedValue('sdk'),
        getProfiles: vi.fn().mockReturnValue([]),
      } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(true), isEnabled: vi.fn().mockReturnValue(true) } as any,
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(true) } as any,
    });
    const sdkRes = createMockRes();
    await sdkRoutes.handleGetCapabilities(createMockReq(), sdkRes);
    const sdkClaude = JSON.parse(sdkRes.body).runtimes.claude;
    expect(sdkClaude.backendMode).toBe('sdk');
    expect(sdkClaude.supportsSteer).toBe(true);
    expect(sdkClaude.supportsSteerWhileBusy).toBe(true);

    const channelRoutes = createCapabilitiesRoutes({
      claudeService: {
        isAvailable: vi.fn().mockResolvedValue(true),
        getBackendMode: vi.fn().mockResolvedValue('channel'),
        getProfiles: vi.fn().mockReturnValue([]),
      } as any,
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(true), isEnabled: vi.fn().mockReturnValue(true) } as any,
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(true) } as any,
    });
    const channelRes = createMockRes();
    await channelRoutes.handleGetCapabilities(createMockReq(), channelRes);
    const channelClaude = JSON.parse(channelRes.body).runtimes.claude;
    expect(channelClaude.supportsSteer).toBe(false);
    expect(channelClaude.supportsSteerWhileBusy).toBe(false);
  });

  // Phase 1.1 — disabled runtime must be advertised as enabled:false AND
  // available:false distinctly from "not installed", without silently
  // substituting another runtime. The opencode binary remains on PATH
  // (isAvailable() true) but OPENCODE_ENABLED=false (isEnabled() false).
  it('advertises OpenCode as enabled:false / available:false when disabled but installed', async () => {
    const routes = createCapabilitiesRoutes({
      claudeService: {
        isAvailable: vi.fn().mockResolvedValue(true),
        getBackendMode: vi.fn().mockResolvedValue('direct'),
        getProfiles: vi.fn().mockReturnValue([]),
      } as any,
      opencodeService: {
        isAvailable: vi.fn().mockResolvedValue(true),
        isEnabled: vi.fn().mockReturnValue(false),
      } as any,
      antigravityService: {
        isAvailable: vi.fn().mockResolvedValue(false),
      } as any,
    });

    const res = createMockRes();
    await routes.handleGetCapabilities(createMockReq(), res);

    const body = JSON.parse(res.body);
    expect(body.runtimes.opencode).toMatchObject({ enabled: false, available: false });
    // Other runtimes remain enabled and are not silently substituted.
    expect(body.runtimes.claude.enabled).toBe(true);
    expect(body.runtimes.pi.enabled).toBe(true);
    expect(body.runtimes.antigravity.enabled).toBe(true);
  });

  it('advertises the contract 1.65.0 sessionClass and sessionArchive features', async () => {
    const routes = createCapabilitiesRoutes({
      claudeService: {
        isAvailable: vi.fn().mockResolvedValue(false),
        getBackendMode: vi.fn().mockResolvedValue('direct'),
        getProfiles: vi.fn().mockReturnValue([]),
      } as unknown as CapabilitiesRoutesDeps['claudeService'],
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false), isEnabled: vi.fn().mockReturnValue(true) } as unknown as CapabilitiesRoutesDeps['opencodeService'],
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) } as unknown as CapabilitiesRoutesDeps['antigravityService'],
    });

    const res = createMockRes();
    await routes.handleGetCapabilities(createMockReq(), res);

    expect(res.statusCode).toBe(200);
    const features = JSON.parse(res.body).features;
    expect(features.sessionClass).toEqual({
      field: 'sessionClass',
      values: ['validation'],
      createSurfaces: ['POST /sessions', 'POST /sessions/batch', 'POST /sessions/adopt-native'],
      echoSurfaces: ['create/batch/adopt-native responses', 'GET /sessions', 'GET /sessions/:id', 'GET /sessions/native'],
      derivation: 'caller-declared "validation" OR PI_WEB_UI_VALIDATION_MODE=true on this server',
      immutable: true,
    });
    expect(features.sessionArchive.endpoints).toEqual(['POST /sessions/:id/archive', 'POST /sessions/:id/unarchive']);
    expect(features.sessionArchive.idempotent).toBe(true);
    expect(features.sessionArchive.guards.pinned).toContain('SESSION_PINNED');
    expect(features.sessionArchive.guards.liveTurn).toContain('SESSION_BUSY');
  });

  it('advertises the shipped default provider policy with no blocked providers', async () => {
    // No explicit blockedPiProviders: exercises the config default
    // (openai and openrouter liberated 2026-09-11; the env override still re-blocks).
    const routes = createCapabilitiesRoutes({
      claudeService: {
        isAvailable: vi.fn().mockResolvedValue(false),
        getBackendMode: vi.fn().mockResolvedValue('direct'),
        getProfiles: vi.fn().mockReturnValue([]),
      } as unknown as CapabilitiesRoutesDeps['claudeService'],
      opencodeService: { isAvailable: vi.fn().mockResolvedValue(false), isEnabled: vi.fn().mockReturnValue(true) } as unknown as CapabilitiesRoutesDeps['opencodeService'],
      antigravityService: { isAvailable: vi.fn().mockResolvedValue(false) } as unknown as CapabilitiesRoutesDeps['antigravityService'],
    });

    const res = createMockRes();
    await routes.handleGetCapabilities(createMockReq(), res);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).features.piProviderPolicy).toEqual({ blockedProviders: [] });
  });
});
