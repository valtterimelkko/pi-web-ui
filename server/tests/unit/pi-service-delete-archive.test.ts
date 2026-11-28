import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

vi.mock('../../src/config.js', () => ({
  config: {
    piAgentDir: '/tmp/test-pi-agent',
    voiceMaxSessions: 50,
    voiceHandshakeTestMode: false,
    voiceHandshakeProbeTimeoutMs: 5000,
    voiceSttProvider: 'openai',
    voiceTtsProvider: 'openai',
    piSettingsUiEnabled: true,
    agentOsEnabled: false,
    indexEventsMaxBytes: 4 * 1024 * 1024,
  },
}));

vi.mock('../../src/logging/logger.js', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    errorObject: vi.fn(),
  }),
  setLogLevel: vi.fn(),
  setLogTap: vi.fn(),
}));

vi.mock('node:child_process', () => {
  return {
    spawn: vi.fn(() => {
      const handlers: Record<string, (...args: unknown[]) => void> = {};
      const stdoutHandlers: Record<string, (...args: unknown[]) => void> = {};
      const stderrHandlers: Record<string, (...args: unknown[]) => void> = {};
      const proc = {
        stdout: { on: (event: string, cb: (...args: unknown[]) => void) => { stdoutHandlers[event] = cb; } },
        stderr: { on: (event: string, cb: (...args: unknown[]) => void) => { stderrHandlers[event] = cb; } },
        on: (event: string, cb: (...args: unknown[]) => void) => { handlers[event] = cb; },
        kill: vi.fn(),
        pid: 12345,
      };
      setTimeout(() => {
        stdoutHandlers['data']?.(Buffer.from(JSON.stringify({ type: 'session', cwd: '/tmp' }) + '\n'));
        handlers['close']?.(0);
      }, 5);
      return proc;
    }),
    execFile: vi.fn(),
  };
});

import { PiService } from '../../src/pi/pi-service.js';

describe('PiService.deleteSession archive-before-delete', () => {
  let scratch: string;
  let home: string;
  let archiveRoot: string;
  let mirrorRoot: string;
  let originalHome: string | undefined;
  let originalArchiveRoot: string | undefined;
  const service = new PiService();

  beforeEach(async () => {
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'recovery-pwuarch-pi-service-delete-'));
    home = path.join(scratch, 'home');
    archiveRoot = path.join(scratch, 'archive');
    mirrorRoot = path.join(archiveRoot, 'mirror');
    await fs.mkdir(mirrorRoot, { recursive: true });
    originalHome = process.env.HOME;
    originalArchiveRoot = process.env.SESSION_ARCHIVE_ROOT;
    process.env.HOME = home;
    process.env.SESSION_ARCHIVE_ROOT = archiveRoot;
    vi.clearAllMocks();
  });

  afterEach(async () => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalArchiveRoot === undefined) delete process.env.SESSION_ARCHIVE_ROOT;
    else process.env.SESSION_ARCHIVE_ROOT = originalArchiveRoot;
    await fs.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });

  it('hardlinks the Pi session JSONL into the mirror before unlinking it', async () => {
    const file = path.join(home, '.pi/agent/sessions/--tmp--', 'session.jsonl');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{"type":"session"}\n', 'utf-8');
    const before = await fs.stat(file);

    await service.deleteSession(file);

    await expect(fs.stat(file)).rejects.toThrow();
    const archived = path.join(mirrorRoot, path.relative(home, file));
    const copied = await fs.stat(archived);
    expect(copied.ino).toBe(before.ino);
    expect(copied.dev).toBe(before.dev);
    expect(await fs.readFile(archived, 'utf-8')).toBe('{"type":"session"}\n');
  });
});
