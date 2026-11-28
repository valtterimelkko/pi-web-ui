import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ClaudeProcessPool } from '../../../src/claude/claude-process-pool.js';
import { ClaudeProfileSchema, resolveProfile, type ResolvedClaudeLaunch } from '../../../src/claude/claude-profiles.js';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';

// Helper: create a fake child process with a proper Readable stdout
function createFakeProc(lines: string[]) {
  const proc = new EventEmitter() as any;
  proc.pid = 12345;
  proc.stdout = Readable.from(lines.map((l) => l + '\n'));
  proc.stderr = new EventEmitter();
  // Simulate process exit after stdout is consumed
  proc.stdout.on('end', () => {
    setTimeout(() => proc.emit('exit', 0, null), 5);
  });
  return proc;
}

// Mock spawn
vi.mock('node:child_process', async () => {
  const actual = await vi.importActual('node:child_process');
  return {
    ...actual,
    spawn: vi.fn(() => {
      return createFakeProc([
        JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-sonnet-5', session_id: 'test-uuid', tools: ['Bash', 'Read'], cwd: '/tmp/test', permissionMode: 'dontAsk', apiKeySource: 'none' }),
        JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 'test-uuid', total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 } }),
      ]);
    }),
    execSync: vi.fn((cmd: string) => {
      if (cmd.startsWith('which')) return '/usr/local/bin/claude\n';
      return '';
    }),
  };
});

// Import after mock
const { spawn } = await import('node:child_process');

describe('ClaudeProcessPool profile-aware spawning', () => {
  let pool: ClaudeProcessPool;

  beforeEach(() => {
    vi.mocked(spawn).mockClear();
    pool = new ClaudeProcessPool(10, 0, vi.fn().mockResolvedValue(false));
  });

  it('spawns with the resolved profile launch: native endpoint only, profile allowedTools', async () => {
    // A stale endpoint/token override in the pool's own environment must not
    // reach the subprocess once a profile launch is resolved.
    process.env.ANTHROPIC_BASE_URL = 'https://stale.example.invalid/anthropic';
    process.env.ANTHROPIC_AUTH_TOKEN = 'stale-token';
    const resolvedLaunch: ResolvedClaudeLaunch = resolveProfile(ClaudeProfileSchema.parse({
      id: 'sonnet-sdk',
      label: 'Sonnet SDK',
      backend: 'cli-direct',
      launcherType: 'native-env',
      model: 'sonnet',
      settingSources: ['user', 'project'],
      skills: 'all',
      permissionMode: 'dontAsk',
      allowedTools: ['Read', 'Write', 'Skill'],
    }));
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    expect(resolvedLaunch.providerId).toBe('anthropic');

    await pool.spawn(
      {
        sessionId: 'test-sess',
        claudeSessionId: '00000000-0000-0000-0000-000000000001',
        cwd: '/tmp/test-profile-spawn',
        model: 'sonnet',
        prompt: 'hello',
        resolvedLaunch,
      },
      () => {},
      () => {},
    );

    expect(spawn).toHaveBeenCalledTimes(1);
    const call = vi.mocked(spawn).mock.calls[0];
    const [executable, args, options] = call;

    // Should use the resolved absolute path
    expect(executable).toContain('claude');
    // The subprocess talks only to the native Anthropic subscription: no
    // pay-per-use key, no inherited endpoint override, no bearer token.
    expect(options.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(options.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(options.env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBeUndefined();
    // API key should NOT be present
    expect(options.env.ANTHROPIC_API_KEY).toBeUndefined();
    // Should use allowedTools from profile
    expect(args).toContain('--allowedTools');
    const toolsIdx = args.indexOf('--allowedTools');
    expect(args[toolsIdx + 1]).toBe('Read,Write,Skill');
  });

  it('strips API keys when no resolvedLaunch (legacy behavior)', async () => {
    process.env.ANTHROPIC_API_KEY = 'should-be-stripped';
    process.env.ANTHROPIC_AUTH_TOKEN = 'should-be-stripped';

    await pool.spawn(
      {
        sessionId: 'test-sess-2',
        claudeSessionId: '00000000-0000-0000-0000-000000000002',
        cwd: '/tmp/test-legacy-spawn',
        model: 'sonnet',
        prompt: 'hello',
      },
      () => {},
      () => {},
    );

    expect(spawn).toHaveBeenCalledTimes(1);
    const call = vi.mocked(spawn).mock.calls[0];
    const [, , options] = call;

    // Legacy behavior: strip both keys
    expect(options.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(options.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();

    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
  });

  it('uses model from resolvedLaunch when provided', async () => {
    const resolvedLaunch: ResolvedClaudeLaunch = {
      executable: 'claude',
      env: { ...process.env },
      model: 'opus',
      modelMode: 'claude-alias',
      backend: 'cli-direct',
      sdkOptions: {
        settingSources: ['user', 'project'],
        skills: 'all',
        permissionMode: 'dontAsk',
        allowedTools: ['Read'],
      },
      cliArgsBase: [],
      providerId: 'anthropic',
    };

    await pool.spawn(
      {
        sessionId: 'test-sess-3',
        claudeSessionId: '00000000-0000-0000-0000-000000000003',
        cwd: '/tmp/test-model-spawn',
        model: 'sonnet', // pool options model
        prompt: 'hello',
        resolvedLaunch,
      },
      () => {},
      () => {},
    );

    const call = vi.mocked(spawn).mock.calls[0];
    const args = call[1] as string[];
    const modelIdx = args.indexOf('--model');
    expect(args[modelIdx + 1]).toBe('opus'); // from resolvedLaunch, not options.model
  });

  it('forwards --effort when an effort level is provided', async () => {
    await pool.spawn(
      {
        sessionId: 'test-sess-effort',
        claudeSessionId: '00000000-0000-0000-0000-000000000004',
        cwd: '/tmp/test-effort-spawn',
        model: 'sonnet',
        prompt: 'hello',
        effort: 'xhigh',
      },
      () => {},
      () => {},
    );

    const call = vi.mocked(spawn).mock.calls[0];
    const args = call[1] as string[];
    const effortIdx = args.indexOf('--effort');
    expect(effortIdx).toBeGreaterThan(-1);
    expect(args[effortIdx + 1]).toBe('xhigh');
  });

  it('omits --effort when no effort level is provided', async () => {
    await pool.spawn(
      {
        sessionId: 'test-sess-no-effort',
        claudeSessionId: '00000000-0000-0000-0000-000000000005',
        cwd: '/tmp/test-no-effort-spawn',
        model: 'sonnet',
        prompt: 'hello',
      },
      () => {},
      () => {},
    );

    const call = vi.mocked(spawn).mock.calls[0];
    const args = call[1] as string[];
    expect(args.indexOf('--effort')).toBe(-1);
  });
});
