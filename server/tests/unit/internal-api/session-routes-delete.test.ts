import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'http';
import { PassThrough, Writable } from 'stream';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { createSessionRoutes } from '../../../src/internal-api/routes/sessions.js';
import { setLogTap } from '../../../src/logging/logger.js';

function createJsonReq(method: string, url: string, body?: unknown): IncomingMessage {
  const req = new PassThrough() as IncomingMessage;
  (req as any).method = method;
  (req as any).url = url;
  (req as any).headers = { 'content-type': 'application/json' };
  process.nextTick(() => {
    if (body !== undefined) {
      req.emit('data', Buffer.from(JSON.stringify(body)));
    }
    req.emit('end');
  });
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

function json(res: { body: string }): any {
  return JSON.parse(res.body);
}

/** SSE-capable mock res: captures streamed chunks and the 'close' callback so a
 * test can simulate Node firing 'close' after res.end(). */
function createSSERes(): ServerResponse & { chunks: string[]; isClosed: boolean; _closeCb?: () => void } {
  const chunks: Buffer[] = [];
  const res = new Writable({
    write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      chunks.push(chunk);
      callback();
    },
  }) as unknown as ServerResponse & { chunks: string[]; isClosed: boolean; _closeCb?: () => void };
  res.statusCode = 200;
  res.isClosed = false;
  res.setHeader = vi.fn();
  res.writeHead = vi.fn(function (this: typeof res, code: number) { res.statusCode = code; return this; });
  res.write = vi.fn(function (this: typeof res, chunk: Buffer | string) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    res.chunks = chunks.map((c) => c.toString());
    return true;
  }) as any;
  res.end = vi.fn(function (this: typeof res, data?: string | Buffer) {
    if (data) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
    res.chunks = chunks.map((c) => c.toString());
    res.isClosed = true;
    return this;
  }) as any;
  res.getHeader = vi.fn();
  res.on = vi.fn((event: string, cb: () => void) => { if (event === 'close') res._closeCb = cb; return res; });
  return res;
}

describe('createSessionRoutes — DELETE file cleanup', () => {
  let dir: string;
  let homeDir: string;
  let archiveRoot: string;
  let mirrorRoot: string;
  let piDir: string;
  let claudeDir: string;
  let antigravityDir: string;
  let originalHome: string | undefined;
  let originalArchiveRoot: string | undefined;
  let registry: any;
  let claudeService: any;
  let opencodeService: any;
  let antigravityService: any;
  let multiSessionManager: any;
  let piService: any;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'recovery-pwuarch-pi-delete-routes-'));
    homeDir = path.join(dir, 'home');
    archiveRoot = path.join(dir, 'archive');
    mirrorRoot = path.join(archiveRoot, 'mirror');
    piDir = path.join(homeDir, 'pi-sessions');
    claudeDir = path.join(homeDir, 'claude-sessions');
    antigravityDir = path.join(homeDir, 'antigravity-sessions');
    await fs.mkdir(mirrorRoot, { recursive: true });
    originalHome = process.env.HOME;
    originalArchiveRoot = process.env.SESSION_ARCHIVE_ROOT;
    process.env.HOME = homeDir;
    process.env.SESSION_ARCHIVE_ROOT = archiveRoot;

    registry = {
      get: vi.fn(),
      listAll: vi.fn().mockResolvedValue([]),
      delete: vi.fn().mockResolvedValue(undefined),
      upsert: vi.fn().mockResolvedValue(undefined),
    };

    claudeService = {
      isRunning: vi.fn(() => false),
      isAvailable: vi.fn().mockResolvedValue(true),
      abort: vi.fn(),
      unpinSession: vi.fn(() => true),
      pinSession: vi.fn(() => true),
      isSessionPinned: vi.fn(() => false),
      getSessionStats: vi.fn().mockResolvedValue(null),
      getContextUsage: vi.fn().mockResolvedValue(null),
      getBackendMode: vi.fn().mockResolvedValue('direct'),
    };

    opencodeService = {
      isRunning: vi.fn(() => false),
      isAvailable: vi.fn().mockResolvedValue(true),
      abort: vi.fn(),
      unpinSession: vi.fn(() => true),
      pinSession: vi.fn(() => true),
      isSessionPinned: vi.fn(() => false),
      getSessionStats: vi.fn().mockResolvedValue(null),
      getContextUsage: vi.fn().mockResolvedValue(null),
    };

    antigravityService = {
      isRunning: vi.fn(() => false),
      isAvailable: vi.fn().mockResolvedValue(true),
      abort: vi.fn(),
      unpinSession: vi.fn(() => true),
      pinSession: vi.fn(() => true),
      isSessionPinned: vi.fn(() => false),
      getSessionStats: vi.fn().mockResolvedValue(null),
    };

    multiSessionManager = {
      getAgentSession: vi.fn(() => null),
      unpinSession: vi.fn(() => true),
      disposeLoadedSession: vi.fn(() => true),
    };

    piService = { setModel: vi.fn().mockResolvedValue(undefined) };
  });

  afterEach(async () => {
    setLogTap(null);
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalArchiveRoot === undefined) delete process.env.SESSION_ARCHIVE_ROOT;
    else process.env.SESSION_ARCHIVE_ROOT = originalArchiveRoot;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });

  function makeRoutes() {
    return createSessionRoutes({
      claudeService,
      opencodeService,
      antigravityService,
      multiSessionManager,
      sessionRegistry: registry,
      piService,
      internalClientId: 'internal-test',
      watchDir: path.join(dir, 'watches'),
      pinDir: path.join(dir, 'pins'),
      piSessionDir: piDir,
      claudeSessionDir: claudeDir,
      antigravitySessionDir: antigravityDir,
    });
  }

  it('releases API and watch claims before deleting registry state', async () => {
    const sessionId = 'claude-claimed';
    registry.get.mockResolvedValue({ id: sessionId, sdkType: 'claude', path: sessionId, cwd: '/root/proj', status: 'idle' });
    const routes = makeRoutes();
    await routes.ready;

    const retentionRes = createMockRes();
    await routes.handleSessionControl(createJsonReq('POST', '/control', {
      action: 'acquire_retention',
      retention: { mode: 'resident', ownerId: 'owner-a' },
    }), retentionRes, sessionId);
    const watchRes = createMockRes();
    await routes.handleRegisterWatch(createJsonReq('POST', '/watch', {
      conditions: [{ type: 'event_type', eventType: 'agent_end' }], pin: true,
    }), watchRes, sessionId);

    const deleteRes = createMockRes();
    await routes.handleDeleteSession(createJsonReq('DELETE', `/api/v1/sessions/${sessionId}`), deleteRes, sessionId);

    expect(deleteRes.statusCode).toBe(200);
    expect(claudeService.unpinSession).toHaveBeenCalledWith(sessionId, expect.stringMatching(/^internal-api:/));
    expect(claudeService.unpinSession).toHaveBeenCalledWith(sessionId, `watch:watch-${sessionId}`);
    const registryDeleteOrder = registry.delete.mock.invocationCallOrder[0];
    for (const order of claudeService.unpinSession.mock.invocationCallOrder) expect(order).toBeLessThan(registryDeleteOrder);
    await routes.shutdown();
  });

  it('deletes a Pi session file on DELETE', async () => {
    const sessionId = 'pi-session-1';
    const sessionFile = path.join(piDir, '--root--', '2026-03-01T00-00-00-000Z_pi-session-1.jsonl');
    await fs.mkdir(path.dirname(sessionFile), { recursive: true });
    await fs.writeFile(sessionFile, '{"type":"session","id":"pi-session-1"}\n', 'utf-8');

    registry.get.mockResolvedValue({
      id: sessionId,
      sdkType: 'pi',
      path: sessionFile,
      cwd: '/root/proj',
      status: 'idle',
    });

    const routes = makeRoutes();
    const res = createMockRes();
    await routes.handleDeleteSession(createJsonReq('DELETE', `/api/v1/sessions/${sessionId}`), res, sessionId);

    expect(res.statusCode).toBe(200);
    expect(json(res)).toMatchObject({ success: true });
    await expect(fs.stat(sessionFile)).rejects.toThrow();
    const archived = path.join(mirrorRoot, path.relative(homeDir, sessionFile));
    await expect(fs.stat(archived)).resolves.toBeDefined();
    expect(await fs.readFile(archived, 'utf-8')).toBe('{"type":"session","id":"pi-session-1"}\n');
    expect(multiSessionManager.disposeLoadedSession).toHaveBeenCalledWith(sessionFile);
    expect(registry.delete).toHaveBeenCalledWith(sessionId);
  });

  it('deletes a Pi session directory on DELETE after archiving every file in it', async () => {
    const sessionId = 'pi-dir-session';
    const sessionDir = path.join(piDir, '--root--');
    const sessionFile = path.join(sessionDir, '2026-03-01T00-00-00-000Z_old.jsonl');
    await fs.mkdir(path.join(sessionDir, 'nested'), { recursive: true });
    await fs.writeFile(sessionFile, '{"type":"session","id":"pi-dir-session"}\n', 'utf-8');
    await fs.writeFile(path.join(sessionDir, 'nested', 'sidecar.json'), '{}\n', 'utf-8');

    registry.get.mockResolvedValue({
      id: sessionId,
      sdkType: 'pi',
      path: sessionDir,
      cwd: '/root/proj',
      status: 'idle',
    });

    const routes = makeRoutes();
    const res = createMockRes();
    await routes.handleDeleteSession(createJsonReq('DELETE', `/api/v1/sessions/${sessionId}`), res, sessionId);

    expect(res.statusCode).toBe(200);
    expect(json(res)).toMatchObject({ success: true });
    await expect(fs.stat(sessionDir)).rejects.toThrow();
    for (const live of [sessionFile, path.join(sessionDir, 'nested', 'sidecar.json')]) {
      await expect(fs.stat(path.join(mirrorRoot, path.relative(homeDir, live)))).resolves.toBeDefined();
    }
    expect(registry.delete).toHaveBeenCalledWith(sessionId);
  });

  it('deletes a Claude session JSONL on DELETE after archiving it', async () => {
    const sessionId = 'claude-session-1';
    const jsonlFile = path.join(claudeDir, `${sessionId}.jsonl`);
    await fs.mkdir(claudeDir, { recursive: true });
    await fs.writeFile(jsonlFile, 'claude data', 'utf-8');

    registry.get.mockResolvedValue({
      id: sessionId,
      sdkType: 'claude',
      path: jsonlFile,
      cwd: '/root/proj',
      status: 'idle',
    });

    const routes = makeRoutes();
    const res = createMockRes();
    await routes.handleDeleteSession(createJsonReq('DELETE', `/api/v1/sessions/${sessionId}`), res, sessionId);

    expect(res.statusCode).toBe(200);
    expect(json(res)).toMatchObject({ success: true });
    await expect(fs.stat(jsonlFile)).rejects.toThrow();
    expect(await fs.readFile(path.join(mirrorRoot, path.relative(homeDir, jsonlFile)), 'utf-8')).toBe('claude data');
    expect(registry.delete).toHaveBeenCalledWith(sessionId);
  });

  it('deletes an Antigravity session JSONL and agy logs on DELETE after archiving them', async () => {
    const sessionId = 'antigravity-session-1';
    const jsonlFile = path.join(antigravityDir, `${sessionId}.jsonl`);
    const logsDir = path.join(antigravityDir, 'agy-logs');
    const logFile = path.join(logsDir, `${sessionId}-1780000000000-abc.log`);
    const otherLogFile = path.join(logsDir, 'other-session-1780000000000-abc.log');
    await fs.mkdir(logsDir, { recursive: true });
    await fs.writeFile(jsonlFile, 'turn', 'utf-8');
    await fs.writeFile(logFile, 'agy output', 'utf-8');
    await fs.writeFile(otherLogFile, 'other output', 'utf-8');

    registry.get.mockResolvedValue({
      id: sessionId,
      sdkType: 'antigravity',
      path: sessionId,
      cwd: '/root/proj',
      status: 'idle',
    });

    const routes = makeRoutes();
    const res = createMockRes();
    await routes.handleDeleteSession(createJsonReq('DELETE', `/api/v1/sessions/${sessionId}`), res, sessionId);

    expect(res.statusCode).toBe(200);
    expect(json(res)).toMatchObject({ success: true });
    await expect(fs.stat(jsonlFile)).rejects.toThrow();
    await expect(fs.stat(logFile)).rejects.toThrow();
    await expect(fs.stat(otherLogFile)).resolves.toBeDefined();
    expect(await fs.readFile(path.join(mirrorRoot, path.relative(homeDir, jsonlFile)), 'utf-8')).toBe('turn');
    expect(await fs.readFile(path.join(mirrorRoot, path.relative(homeDir, logFile)), 'utf-8')).toBe('agy output');
    await expect(fs.stat(path.join(mirrorRoot, path.relative(homeDir, otherLogFile)))).rejects.toThrow();
    expect(registry.delete).toHaveBeenCalledWith(sessionId);
  });

  it('still deletes when the archive mirror root is missing, logging a warning', async () => {
    const sessionId = 'missing-archive-claude';
    const jsonlFile = path.join(claudeDir, `${sessionId}.jsonl`);
    await fs.mkdir(claudeDir, { recursive: true });
    await fs.writeFile(jsonlFile, 'claude data', 'utf-8');
    process.env.SESSION_ARCHIVE_ROOT = path.join(dir, 'archive-root-that-does-not-exist');
    registry.get.mockResolvedValue({
      id: sessionId,
      sdkType: 'claude',
      path: jsonlFile,
      cwd: '/root/proj',
      status: 'idle',
    });
    const records: Array<{ level: string; msg: string; component: string }> = [];
    setLogTap((record) => records.push(record));

    const routes = makeRoutes();
    const res = createMockRes();
    await routes.handleDeleteSession(createJsonReq('DELETE', `/api/v1/sessions/${sessionId}`), res, sessionId);

    expect(res.statusCode).toBe(200);
    await expect(fs.stat(jsonlFile)).rejects.toThrow();
    await expect(fs.stat(path.join(process.env.SESSION_ARCHIVE_ROOT, 'mirror'))).rejects.toThrow();
    const warning = records.find((record) => record.level === 'warn' && record.component === 'SessionArchive');
    expect(warning).toBeDefined();
    expect(String(warning?.msg)).toContain('archive root is missing');
  });

  it('returns success when files are already missing', async () => {
    const sessionId = 'missing-claude';
    registry.get.mockResolvedValue({
      id: sessionId,
      sdkType: 'claude',
      path: path.join(claudeDir, `${sessionId}.jsonl`),
      cwd: '/root/proj',
      status: 'idle',
    });

    const routes = makeRoutes();
    const res = createMockRes();
    await routes.handleDeleteSession(createJsonReq('DELETE', `/api/v1/sessions/${sessionId}`), res, sessionId);

    expect(res.statusCode).toBe(200);
    expect(json(res)).toMatchObject({ success: true });
  });

  it('disposes every registered per-session handle on DELETE and tombstones late callbacks', async () => {
    const sessionId = 'claude-disposal';
    registry.get.mockResolvedValue({
      id: sessionId,
      sdkType: 'claude',
      path: sessionId,
      cwd: '/root/proj',
      status: 'idle',
    });

    const routes = makeRoutes();
    await routes.ready;

    // Simulate the per-session surfaces (AUQ timer, extension snapshot,
    // queue correlation, drain-like handle) registering ownership.
    const timer = vi.fn();
    const snapshot = vi.fn();
    const correlation = vi.fn();
    const drain = vi.fn();
    routes.disposal.register(sessionId, 'ask-user-question-timer', timer);
    routes.disposal.register(sessionId, 'extension-snapshot', snapshot);
    routes.disposal.register(sessionId, 'queue-correlation', correlation);
    routes.disposal.register(sessionId, 'drain-handle', drain);
    expect(routes.disposal.getCounts()[sessionId]).toBe(4);

    const res = createMockRes();
    await routes.handleDeleteSession(createJsonReq('DELETE', `/api/v1/sessions/${sessionId}`), res, sessionId);

    expect(res.statusCode).toBe(200);
    expect(timer).toHaveBeenCalledTimes(1);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(correlation).toHaveBeenCalledTimes(1);
    expect(drain).toHaveBeenCalledTimes(1);
    expect(routes.disposal.getCounts()[sessionId]).toBeUndefined();
    expect(routes.disposal.isDisposed(sessionId)).toBe(true);

    // A late runtime callback attempting to re-register after deletion runs
    // immediately and cannot repopulate the owner map (tombstone).
    const late = vi.fn();
    routes.disposal.register(sessionId, 'late-callback', late);
    expect(late).toHaveBeenCalledTimes(1);
    expect(routes.disposal.getCounts()[sessionId]).toBeUndefined();
  });

  it('a late broker.publish after DELETE cannot recreate the replay buffer (deletion fence)', async () => {
    const sessionId = 'claude-fence';
    registry.get.mockResolvedValue({
      id: sessionId,
      sdkType: 'claude',
      path: sessionId,
      cwd: '/root/proj',
      status: 'idle',
    });

    const routes = makeRoutes();
    await routes.ready;

    // Pre-delete: a real event is buffered for the session.
    const before = { type: 'agent_start', sessionId, timestamp: 1, data: {} } as any;
    routes.broker.publish(sessionId, before);
    expect(routes.broker.getRecentEvents(sessionId)).toHaveLength(1);

    // Delete the session — tombstones it in the disposal registry, which the
    // broker consults via its isSessionDisposed predicate.
    const res = createMockRes();
    await routes.handleDeleteSession(createJsonReq('DELETE', `/api/v1/sessions/${sessionId}`), res, sessionId);
    expect(res.statusCode).toBe(200);

    // A LATE runtime callback (race: event in flight when delete ran) publishes
    // after deletion. It MUST be dropped — the replay buffer must not be
    // recreated, and no subscriber can be notified.
    const lateSub = vi.fn();
    routes.broker.subscribe(sessionId, lateSub);
    const lateEvent = { type: 'agent_end', sessionId, timestamp: 2, data: {} } as any;
    routes.broker.publish(sessionId, lateEvent);

    expect(routes.broker.getRecentEvents(sessionId)).toHaveLength(0); // cleared on delete, not recreated
    expect(lateSub).not.toHaveBeenCalled(); // late subscriber sees nothing
    expect(routes.broker.subscriberCount(sessionId)).toBe(0);
  });

  it('DELETE closes an active /events SSE stream and clears its ownership (disposal-owned)', async () => {
    const sessionId = 'claude-sse';
    registry.get.mockResolvedValue({
      id: sessionId,
      sdkType: 'claude',
      path: sessionId,
      cwd: '/root/proj',
      status: 'idle',
    });

    const routes = makeRoutes();
    await routes.ready;

    // Open the SSE stream. handleSessionEvents stays open until the client
    // disconnects, so do NOT await it; hold the promise to assert it resolves.
    const eventsReq = new PassThrough() as IncomingMessage;
    (eventsReq as any).method = 'GET';
    (eventsReq as any).url = `/api/v1/sessions/${sessionId}/events`;
    (eventsReq as any).headers = {};
    const sseRes = createSSERes();
    const eventsDone = routes.handleSessionEvents(eventsReq, sseRes, sessionId);
    await new Promise((r) => setImmediate(r)); // let the subscribe/register sync run

    // The SSE stream is now owned by the disposal registry.
    expect(routes.disposal.getCounts()[sessionId]).toBeGreaterThanOrEqual(1);
    expect(sseRes.isClosed).toBe(false);

    // Delete the session. The disposal handle must close the live SSE response
    // (broker.clear alone cannot — it holds no req/res) and drop ownership.
    const res = createMockRes();
    await routes.handleDeleteSession(createJsonReq('DELETE', `/api/v1/sessions/${sessionId}`), res, sessionId);
    expect(res.statusCode).toBe(200);

    expect(sseRes.isClosed).toBe(true); // stream closed + heartbeat cleared by sse.complete
    expect(routes.disposal.getCounts()[sessionId]).toBeUndefined(); // ownership cleared

    // Simulate Node firing 'close' after res.end (the mock doesn't auto-fire it);
    // the handler's promise must then resolve (no leaked pending handler).
    sseRes._closeCb?.();
    await expect(eventsDone).resolves.toBeUndefined();
  });
});
