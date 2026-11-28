import { lstat, mkdir, mkdtemp, readlink, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CommandCodeRuntimeError, CommandCodeService } from '../../../src/command-code/command-code-service.js';
import { getSessionRegistry } from '../../../src/session-registry.js';
import type { CommandCodeProcessRunInput, CommandCodeProcessRunResult } from '../../../src/command-code/command-code-process-runner.js';
import type { NormalizedEvent } from '@pi-web-ui/shared';

class Runner {
  inputs: CommandCodeProcessRunInput[] = [];
  hang = false;
  terminalSessionId?: string;
  async run(input: CommandCodeProcessRunInput): Promise<CommandCodeProcessRunResult> {
    this.inputs.push(input);
    if (this.hang) return new Promise(() => undefined);
    return {
      exitCode: 0, signal: null, stderrTail: '',
      parsed: {
        events: [{ event: { type: 'message_update', text: 'ok' }, lineNumber: 1 }],
        terminal: { type: 'result', subtype: 'success', sessionId: this.terminalSessionId ?? `native-${this.inputs.length}`, finalText: 'ok', usage: { input: 2, output: 3, total: 5 } },
        unknownEventTypes: [], suppressedDuplicateCount: 0, bytes: 1, lineCount: 2,
      },
    };
  }
  async abort() {}
  async shutdown() {}
  isRunning() { return false; }
}

async function harness(options: { models?: string[]; enabled?: boolean; runner?: Runner } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'command-code-service-'));
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'command-code-service-cwd-'));
  const runner = options.runner ?? new Runner();
  const service = new CommandCodeService({
    config: {
      enabled: options.enabled ?? true,
      executablePath: '/opt/bin/cmd',
      stateDir: root,
      allowedCwdRoots: [cwd],
    },
    runner,
    discover: async () => ({ version: '1.23.2', models: options.models ?? ['qwen/qwen3.8-max', 'deepseek/deepseek-v4-flash'], ambiguous: [] }),
    checkExecutable: false,
  });
  return { root, cwd, runner, service };
}

// Native-home preparation only runs when the service owns its process runner
// (ownsProcessRunner = !options.runner), so tests covering it must not inject
// a fake runner. The real runner never spawns a process until sendPrompt.
/** harness() with an injected (module-isolated) service class. `nativeSessionId`
 *  pins the runner's terminal session id — a resumed native conversation keeps
 *  ONE native session id, matching the registry binding. */
async function harnessWith(
  ServiceClass: typeof CommandCodeService,
  options: { models?: string[]; enabled?: boolean; nativeSessionId?: string } = {},
) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'command-code-service-'));
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'command-code-service-cwd-'));
  const runner = new Runner();
  if (options.nativeSessionId) runner.terminalSessionId = options.nativeSessionId;
  const service = new ServiceClass({
    config: {
      enabled: options.enabled ?? true,
      executablePath: '/opt/bin/cmd',
      stateDir: root,
      allowedCwdRoots: [cwd],
    },
    runner,
    discover: async () => ({ version: '1.23.2', models: options.models ?? ['qwen/qwen3.8-max', 'deepseek/deepseek-v4-flash'], ambiguous: [] }),
    checkExecutable: false,
  });
  return { root, cwd, runner, service };
}

async function harnessOwningRunner() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'command-code-service-'));
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'command-code-service-cwd-'));
  const service = new CommandCodeService({
    config: {
      enabled: true,
      executablePath: '/opt/bin/cmd',
      stateDir: root,
      allowedCwdRoots: [cwd],
    },
    discover: async () => ({ version: '1.23.2', models: ['qwen/qwen3.8-max'], ambiguous: [] }),
    checkExecutable: false,
  });
  return { root, cwd, service };
}

describe('Command Code service', () => {
  it('reports disabled without discovery when the runtime is not enabled', async () => {
    const { service } = await harness({ enabled: false });
    await service.init();
    expect(service.isEnabled()).toBe(false);
    expect(service.isAvailable()).toBe(false);
    expect(service.getHealth().status).toBe('disabled');
    expect(await service.listSessions()).toEqual([]);
  });

  it('is available with a discovered catalogue and reports the version diagnostically', async () => {
    const { service } = await harness();
    await service.init();
    expect(service.isAvailable()).toBe(true);
    expect(service.getHealth().version).toBe('1.23.2');
    expect(service.getModels().map((model) => model.id)).toEqual(['qwen/qwen3.8-max', 'deepseek/deepseek-v4-flash']);
  });

  it('marks the runtime unavailable when the CLI advertises no models', async () => {
    const { service } = await harness({ models: [] });
    await service.init();
    expect(service.isAvailable()).toBe(false);
    expect(service.getHealth().status).toBe('exact_model_unavailable');
  });

  it('allows five human pins, rejects a sixth, and keeps Internal API claims independent', async () => {
    const { cwd, service } = await harness();
    await service.init();
    const sessions = [];
    for (let index = 0; index < 6; index++) {
      sessions.push(await service.createSession({ cwd, model: 'qwen/qwen3.8-max' }));
    }

    for (const session of sessions.slice(0, 5)) expect(service.pinSession(session.sessionId)).toBe(true);
    expect(service.pinSession(sessions[5].sessionId)).toBe(false);
    expect(service.pinSession(sessions[5].sessionId, 'internal-api:lease-6')).toBe(true);
    expect(service.unpinSession(sessions[5].sessionId)).toBe(true);
    expect(service.isSessionPinned(sessions[5].sessionId)).toBe(true);
  });

  it('rejects a model that is not advertised and a cwd outside the allowed roots', async () => {
    const { cwd, service } = await harness();
    await service.init();
    await expect(service.createSession({ cwd, model: 'not/advertised' })).rejects.toThrow(CommandCodeRuntimeError);
    await expect(service.createSession({ cwd: os.tmpdir(), model: 'qwen/qwen3.8-max' })).rejects.toThrow(/outside the configured isolated workspace roots/i);
    // The tmpdir is an ancestor of cwd but the root list only contains cwd.
    const outside = await mkdtemp(path.join(os.tmpdir(), 'command-code-service-outside-'));
    await expect(service.createSession({ cwd: outside, model: 'qwen/qwen3.8-max' })).rejects.toThrow(/outside the configured isolated workspace roots/i);
  });

  it('runs one turn per prompt, journals it, and binds the native session id', async () => {
    const { cwd, runner, service } = await harness();
    await service.init();
    const created = await service.createSession({ cwd, model: 'deepseek/deepseek-v4-flash', effort: undefined });
    expect(created.modelSelector).toBe('deepseek/deepseek-v4-flash');

    const events: NormalizedEvent[] = [];
    let completion: Error | undefined;
    await service.sendPrompt(created.sessionId, 'say ok', (event) => events.push(event), (error) => { completion = error; });
    expect(completion).toBeUndefined();
    expect(runner.inputs).toHaveLength(1);
    expect(runner.inputs[0]).toMatchObject({ model: 'deepseek/deepseek-v4-flash', cwd: created.cwd, prompt: 'say ok' });

    const record = await service.getSession(created.sessionId);
    expect(record?.nativeSessionId).toBe('native-1');
    expect(record?.state).toBe('idle');
    expect(record?.lastFinalText).toBe('ok');
    const replay = await service.getReplayEvents(created.sessionId);
    expect(replay.some((event) => event.type === 'agent_end')).toBe(true);
  });

  it('never reuses synthetic message ids across turns of one session', async () => {
    // Command Code synthetic ids (commandcode-message-N) used to restart at 1
    // every prompt, so a second turn re-emitted ids already present in the
    // journal. Replay and the live client both keyed messages by id, which
    // merged later turns' text into the first turn's bubbles and left the
    // duplicates empty. The adapter counter must be scoped to the session.
    const { cwd, service } = await harness({
      runner: new (class extends Runner {
        async run(input: CommandCodeProcessRunInput): Promise<CommandCodeProcessRunResult> {
          this.inputs.push(input);
          return {
            exitCode: 0, signal: null, stderrTail: '',
            parsed: {
              events: [
                { event: { type: 'message_start', role: 'assistant' }, lineNumber: 1 },
                { event: { type: 'message_update', text: 'ok' }, lineNumber: 2 },
              ],
              // A resumed native conversation keeps ONE native session id.
              terminal: { type: 'result', subtype: 'success', sessionId: 'native-1', finalText: 'ok', usage: { input: 2, output: 3, total: 5 } },
              unknownEventTypes: [], suppressedDuplicateCount: 0, bytes: 2, lineCount: 3,
            },
          };
        }
      })(),
    });
    await service.init();
    const created = await service.createSession({ cwd, model: 'qwen/qwen3.8-max' });
    await service.sendPrompt(created.sessionId, 'one', () => undefined, () => undefined);
    await service.sendPrompt(created.sessionId, 'two', () => undefined, () => undefined);
    const record = await service.getSession(created.sessionId);
    expect(record?.state).toBe('idle'); // both turns succeeded
    const replay = await service.getReplayEvents(created.sessionId);
    const startIds = replay
      .filter((e) => e.type === 'message_start')
      .map((e) => (e.data as { id?: string }).id ?? '')
      .filter((id) => id.startsWith('commandcode-message-'));
    expect(startIds.length).toBeGreaterThanOrEqual(2); // assistant bubbles from both turns
    expect(new Set(startIds).size).toBe(startIds.length);
  });

  it('coalesces per-token deltas on replay and exposes projection and journal stats', async () => {
    const { cwd, service } = await harness();
    await service.init();
    const created = await service.createSession({ cwd, model: 'qwen/qwen3.8-max' });
    // Simulate the real journal shape: one message_update per streaming delta.
    const manyDeltas: NormalizedEvent[] = [];
    for (const [index, letter] of ['o', 'k', 'a', 'y'].entries()) {
      manyDeltas.push({
        type: 'message_update', sessionId: created.sessionId, timestamp: index,
        data: { id: 'm1', assistantMessageEvent: { type: 'text_delta', delta: letter } },
      });
    }
    for (const event of manyDeltas) await service.journal.append(created.sessionId, event);

    const replay = await service.getReplayEvents(created.sessionId);
    expect(replay).toHaveLength(1);
    expect((replay[0].data as { assistantMessageEvent: { delta: string } }).assistantMessageEvent.delta).toBe('okay');

    const projection = service.getLastReplayProjection();
    expect(projection).toMatchObject({ sessionId: created.sessionId, inputCount: 4, outputCount: 1, collapsed: 3 });

    const stats = await service.getJournalStats(created.sessionId);
    expect(stats).toMatchObject({ exists: true, eventCount: 4 });
    expect(stats?.byteSize).toBeGreaterThan(0);
  });

  it('accumulates usage and counts on the record and serves complete session stats', async () => {
    // Mirror the real CLI: numeric-string usage with cache tokens, plus tools.
    class ToolRunner extends Runner {
      async run(input: CommandCodeProcessRunInput): Promise<CommandCodeProcessRunResult> {
        const result = await super.run(input);
        result.parsed!.events.push(
          { event: { type: 'tool_start', toolCallId: 't1', toolName: 'bash', args: { command: 'ls' } }, lineNumber: 2 },
          { event: { type: 'tool_result', toolCallId: 't1', result: 'ok' }, lineNumber: 3 },
        );
        result.parsed!.terminal.usage = { inputTokens: '11', outputTokens: '7', cacheReadTokens: '5', cacheWriteTokens: '2' };
        return result;
      }
    }
    const { cwd, service } = await harness({ runner: new ToolRunner() });
    await service.init();
    const created = await service.createSession({ cwd, model: 'qwen/qwen3.8-max' });
    await service.sendPrompt(created.sessionId, 'say ok', () => undefined);

    const record = await service.getSession(created.sessionId);
    expect(record?.tokenUsage).toEqual({ input: 11, output: 7, cacheRead: 5, cacheWrite: 2, total: 18 });
    expect(record?.assistantMessages).toBe(1);
    expect(record?.toolCalls).toBe(1);

    const stats = await service.getSessionStats(created.sessionId);
    expect(stats).toMatchObject({
      sessionId: created.sessionId,
      nativeSessionId: 'native-1',
      cwd,
      model: 'qwen/qwen3.8-max',
      userMessages: 1,
      assistantMessages: 1,
      toolCalls: 1,
      totalMessages: 2,
      tokens: { input: 11, output: 7, cacheRead: 5, cacheWrite: 2, total: 18 },
    });
    expect(stats.sessionFile).toContain(`events/${created.sessionId}.jsonl`);
  });

  it('serves zeroed token stats for legacy records that predate usage accumulation', async () => {
    const { cwd, service } = await harness();
    await service.init();
    const created = await service.createSession({ cwd, model: 'qwen/qwen3.8-max' });
    const stats = await service.getSessionStats(created.sessionId);
    expect(stats.tokens).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
    expect(stats.userMessages).toBe(0);
  });

  it('derives legacy assistant and tool counts from the journal when absent from the record', async () => {
    const { cwd, service } = await harness();
    await service.init();
    const created = await service.createSession({ cwd, model: 'qwen/qwen3.8-max' });
    // Simulate a legacy record: journal has content, record has no counters.
    await service.journal.append(created.sessionId, { type: 'message_start', sessionId: created.sessionId, timestamp: 1, data: { id: 'a1', role: 'assistant' } });
    await service.journal.append(created.sessionId, { type: 'message_update', sessionId: created.sessionId, timestamp: 2, data: { id: 'a1', assistantMessageEvent: { type: 'text_delta', delta: 'hi' } } });
    await service.journal.append(created.sessionId, { type: 'tool_execution_start', sessionId: created.sessionId, timestamp: 3, data: { toolCallId: 't1', toolName: 'bash', args: {} } });
    await service.journal.append(created.sessionId, { type: 'message_start', sessionId: created.sessionId, timestamp: 4, data: { id: 'a2', role: 'assistant' } });
    const stats = await service.getSessionStats(created.sessionId);
    expect(stats.assistantMessages).toBe(2);
    expect(stats.toolCalls).toBe(1);
    expect(stats.totalMessages).toBe(2); // messageCount 0 user + 2 assistant
  });

  it('rejects concurrent prompts for one session and enforces the concurrency limit', async () => {
    const { cwd, runner, service } = await harness();
    await service.init();
    const created = await service.createSession({ cwd, model: 'qwen/qwen3.8-max' });
    runner.hang = true;
    const first = service.sendPrompt(created.sessionId, 'one', () => undefined);
    await expect(service.sendPrompt(created.sessionId, 'two', () => undefined)).rejects.toThrow(/already running/i);
    await service.abort(created.sessionId);
    await first;
    runner.hang = false;
  });

  it('deletes a session, its journal, and its registry entry', async () => {
    const registry = { delete: vi.fn().mockResolvedValue(undefined), listBySdkType: vi.fn().mockResolvedValue([]), upsert: vi.fn().mockResolvedValue(undefined) };
    const root = await mkdtemp(path.join(os.tmpdir(), 'command-code-service-registry-'));
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'command-code-service-cwd-'));
    const runner = new Runner();
    const service = new CommandCodeService({
      config: { enabled: true, executablePath: '/opt/bin/cmd', stateDir: root, allowedCwdRoots: [cwd] },
      runner,
      discover: async () => ({ version: '1.23.2', models: ['qwen/qwen3.8-max'], ambiguous: [] }),
      checkExecutable: false,
      sessionRegistry: registry as any,
    });
    await service.init();
    const archiveRoot = await mkdtemp(path.join(os.tmpdir(), 'recovery-pwuarch-command-code-archive-'));
    await mkdir(path.join(archiveRoot, 'mirror'), { recursive: true });
    vi.stubEnv('HOME', os.tmpdir());
    vi.stubEnv('SESSION_ARCHIVE_ROOT', archiveRoot);
    try {
      const created = await service.createSession({ cwd, model: 'qwen/qwen3.8-max' });
      await service.sendPrompt(created.sessionId, 'say ok', () => undefined, () => undefined);
      expect(registry.upsert).toHaveBeenCalled();
      expect(await service.deleteSession(created.sessionId)).toBe(true);
      expect(await service.getSession(created.sessionId)).toBeUndefined();
      expect(registry.delete).toHaveBeenCalledWith(created.sessionId);
      await expect(service.getReplayEvents(created.sessionId)).rejects.toThrow(CommandCodeRuntimeError);
      const journalMirror = path.join(archiveRoot, 'mirror', path.relative(os.tmpdir(), path.join(root, 'events', `${created.sessionId}.jsonl`)));
      const recordMirror = path.join(archiveRoot, 'mirror', path.relative(os.tmpdir(), path.join(root, 'sessions', `${created.sessionId}.json`)));
      expect(await readFile(journalMirror, 'utf8')).toContain('message_update');
      expect(await readFile(recordMirror, 'utf8')).toContain(created.sessionId);
      await expect(stat(path.join(root, 'events', `${created.sessionId}.jsonl`))).rejects.toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('archives the per-session native home before recursive deletion', async () => {
    const fakeHome = await mkdtemp(path.join(os.tmpdir(), 'recovery-pwuarch-command-code-home-'));
    const archiveRoot = path.join(fakeHome, 'archive');
    await mkdir(path.join(archiveRoot, 'mirror'), { recursive: true });
    const root = path.join(fakeHome, 'command-code-state');
    const cwd = path.join(fakeHome, 'cwd');
    await mkdir(cwd, { recursive: true });
    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('SESSION_ARCHIVE_ROOT', archiveRoot);
    try {
      const service = new CommandCodeService({
        config: { enabled: true, executablePath: '/opt/bin/cmd', stateDir: root, allowedCwdRoots: [cwd] },
        discover: async () => ({ version: '1.23.2', models: ['qwen/qwen3.8-max'], ambiguous: [] }),
        checkExecutable: false,
      });
      await service.init();
      const created = await service.createSession({ cwd, model: 'qwen/qwen3.8-max' });
      const nativeTranscript = path.join(root, 'native-home', created.sessionId, '.commandcode', 'projects', '-x', 'native.jsonl');
      await mkdir(path.dirname(nativeTranscript), { recursive: true });
      await writeFile(nativeTranscript, '{"native":true}\n');
      const copiedAuth = path.join(root, 'native-home', created.sessionId, '.commandcode', 'auth.json');
      await mkdir(path.dirname(copiedAuth), { recursive: true });
      await writeFile(copiedAuth, '{}\n');

      expect(await service.deleteSession(created.sessionId)).toBe(true);

      await expect(stat(path.join(root, 'native-home', created.sessionId))).rejects.toThrow();
      const mirrored = path.join(archiveRoot, 'mirror', path.relative(fakeHome, nativeTranscript));
      expect(await readFile(mirrored, 'utf8')).toBe('{"native":true}\n');
      await expect(stat(path.join(archiveRoot, 'mirror', path.relative(fakeHome, copiedAuth)))).rejects.toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('archives an invalid session native home before startup cleanup removes it', async () => {
    const fakeHome = await mkdtemp(path.join(os.tmpdir(), 'recovery-pwuarch-command-code-invalid-home-'));
    const archiveRoot = path.join(fakeHome, 'archive');
    await mkdir(path.join(archiveRoot, 'mirror'), { recursive: true });
    const root = path.join(fakeHome, 'command-code-state');
    const cwd = path.join(fakeHome, 'cwd');
    const invalidId = 'invalidbutvalidchars';
    const nativeTranscript = path.join(root, 'native-home', invalidId, '.commandcode', 'projects', '-x', 'native.jsonl');
    await mkdir(path.join(root, 'sessions'), { recursive: true });
    await writeFile(path.join(root, 'sessions', `${invalidId}.json`), '{}\n');
    await mkdir(path.dirname(nativeTranscript), { recursive: true });
    await writeFile(nativeTranscript, '{"native":true}\n');
    await mkdir(cwd, { recursive: true });
    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('SESSION_ARCHIVE_ROOT', archiveRoot);
    try {
      const service = new CommandCodeService({
        config: { enabled: true, executablePath: '/opt/bin/cmd', stateDir: root, allowedCwdRoots: [cwd] },
        discover: async () => ({ version: '1.23.2', models: ['qwen/qwen3.8-max'], ambiguous: [] }),
        checkExecutable: false,
      });

      await service.init();

      await expect(stat(path.join(root, 'native-home', invalidId))).rejects.toThrow();
      const mirrored = path.join(archiveRoot, 'mirror', path.relative(fakeHome, nativeTranscript));
      expect(await readFile(mirrored, 'utf8')).toBe('{"native":true}\n');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('treats a stored session as accessible while its cwd stays within the allowed roots', async () => {
    const { cwd, service } = await harness();
    await service.init();
    const created = await service.createSession({ cwd, model: 'qwen/qwen3.8-max' });
    expect(await service.hasSession(created.sessionId)).toBe(true);
    // Accessibility no longer depends on capability hashes or shadow gates;
    // only existence, deletion state, and the cwd root policy matter.
    expect((await service.getSession(created.sessionId))?.sessionId).toBe(created.sessionId);
  });

  it('mirrors the operator\'s user-scope mods into the session native home', async () => {
    const fakeHome = await mkdtemp(path.join(os.tmpdir(), 'command-code-service-home-'));
    const modsDir = path.join(fakeHome, '.commandcode', 'mods');
    await mkdir(modsDir, { recursive: true });
    await writeFile(path.join(modsDir, 'test-mod.ts'), '// test mod\n');
    // Symlinks point outside the operator home and must never be followed
    // into the session-private native home.
    await symlink('/etc/hostname', path.join(modsDir, 'escape.ts'));
    vi.stubEnv('HOME', fakeHome);
    try {
      const { root, cwd, service } = await harnessOwningRunner();
      await service.init();
      const created = await service.createSession({ cwd, model: 'qwen/qwen3.8-max' });
      const sessionMods = path.join(root, 'native-home', created.sessionId, '.commandcode', 'mods');
      expect(await readFile(path.join(sessionMods, 'test-mod.ts'), 'utf8')).toBe('// test mod\n');
      // The symlink is skipped outright, not copied through.
      expect(await lstat(path.join(sessionMods, 'escape.ts')).catch(() => undefined)).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('replicates the operator\'s skills symlinks and user AGENTS.md into the session native home', async () => {
    const fakeHome = await mkdtemp(path.join(os.tmpdir(), 'command-code-service-home-'));
    const skillsSource = await mkdtemp(path.join(os.tmpdir(), 'command-code-service-skills-'));
    await mkdir(path.join(fakeHome, '.commandcode'), { recursive: true });
    await mkdir(path.join(fakeHome, '.agents'), { recursive: true });
    // The operator topology: both harness skill locations are symlinks into
    // one canonical shared skills source.
    await symlink(skillsSource, path.join(fakeHome, '.agents', 'skills'));
    await symlink(skillsSource, path.join(fakeHome, '.commandcode', 'skills'));
    await writeFile(path.join(fakeHome, '.commandcode', 'AGENTS.md'), '# global instructions\n');
    vi.stubEnv('HOME', fakeHome);
    try {
      const { root, cwd, service } = await harnessOwningRunner();
      await service.init();
      const created = await service.createSession({ cwd, model: 'qwen/qwen3.8-max' });
      const sessionHome = path.join(root, 'native-home', created.sessionId);
      // Both skill locations are replicated as symlinks to the same source,
      // so the harness's HOME-scoped discovery finds the shared skills.
      expect(await readlink(path.join(sessionHome, '.agents', 'skills'))).toBe(skillsSource);
      expect(await readlink(path.join(sessionHome, '.commandcode', 'skills'))).toBe(skillsSource);
      // The user-scope AGENTS.md is mirrored as a read-only regular file.
      const agentsStat = await lstat(path.join(sessionHome, '.commandcode', 'AGENTS.md'));
      expect(agentsStat.isFile()).toBe(true);
      expect(agentsStat.mode & 0o777).toBe(0o400);
      expect(await readFile(path.join(sessionHome, '.commandcode', 'AGENTS.md'), 'utf8')).toBe('# global instructions\n');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('creates sessions normally when the operator has no user-scope mods installed', async () => {
    const fakeHome = await mkdtemp(path.join(os.tmpdir(), 'command-code-service-home-'));
    vi.stubEnv('HOME', fakeHome);
    try {
      const { cwd, service } = await harnessOwningRunner();
      await service.init();
      const created = await service.createSession({ cwd, model: 'qwen/qwen3.8-max' });
      expect((await service.getSession(created.sessionId))?.sessionId).toBe(created.sessionId);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('restores a session record from registry when hasSession is called for an adopted native session', async () => {
    const { root, cwd, service } = await harness();
    await service.init();
    const nativeUuid = '11111111-2222-3333-4444-555555555555';
    const registry = getSessionRegistry(path.join(root, 'session-registry.json'));
    await registry.upsert({
      id: nativeUuid,
      sdkType: 'commandcode',
      path: path.join(cwd, `${nativeUuid}.jsonl`),
      commandCodeNativeSessionId: nativeUuid,
      cwd,
      status: 'idle',
    });
    expect(await service.hasSession(nativeUuid)).toBe(true);
    const restored = await service.getSession(nativeUuid);
    expect(restored).toBeDefined();
    expect(restored?.sessionId).toBe(nativeUuid);
    expect(restored?.nativeSessionId).toBe(nativeUuid);
    expect(restored?.cwd).toBe(cwd);
  });

  it('restores a session record from registry when sendPrompt is called for an adopted native session', async () => {
    // The service resolves the registry through the process-wide singleton
    // (getSessionRegistry with no path). Isolate the module graph so this test
    // owns the only registry instance, mirroring production.
    vi.resetModules();
    const [{ CommandCodeService: IsolatedService }, { getSessionRegistry: isolatedGetRegistry }] = await Promise.all([
      import('../../../src/command-code/command-code-service.js'),
      import('../../../src/session-registry.js'),
    ]);
    const nativeUuid = '22222222-3333-4444-5555-666666666666';
    const { root, cwd, service } = await harnessWith(IsolatedService, { nativeSessionId: nativeUuid });
    await service.init();
    const registry = isolatedGetRegistry(path.join(root, 'session-registry.json'));
    await registry.upsert({
      id: nativeUuid,
      sdkType: 'commandcode',
      path: path.join(cwd, `${nativeUuid}.jsonl`),
      commandCodeNativeSessionId: nativeUuid,
      cwd,
      status: 'idle',
    });
    // A resumed native conversation keeps ONE native session id: the runner
    // reports the resumed id, matching the registry binding (drift guard).

    // An adopted-native child has registry linkage but NO Command Code store
    // record until a runtime binds it. Prompting it (Internal API or browser
    // path both call sendPrompt directly) must lazily restore the record from
    // the registry — the same contract hasSession/getSession already honour —
    // instead of throwing 'Command Code session not found'.
    const events: NormalizedEvent[] = [];
    await new Promise<void>((resolve, reject) => {
      void service
        .sendPrompt(nativeUuid, 'ADOPTED-NATIVE-CONTINUATION', (event) => events.push(event), (error) => (error ? reject(error) : resolve()))
        .catch(reject);
    });

    const restored = await service.getSession(nativeUuid);
    expect(restored).toBeDefined();
    expect(restored?.nativeSessionId).toBe(nativeUuid);
    expect(restored?.state).not.toBe('running');
    expect(restored?.messageCount).toBe(1);
  });
});
