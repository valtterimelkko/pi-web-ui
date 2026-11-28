import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { SessionCleanupService } from '../../src/session-cleanup.js';
import { setLogTap } from '../../src/logging/logger.js';
import { migrateV1ToV2, deriveLegacyArrays, isV2, type V1Preferences } from '../../src/routes/session-meta.js';

const mockRegistryEntries: Map<string, any> = new Map();
const mockRegistry = {
  get: vi.fn(async (id: string) => mockRegistryEntries.get(id)),
  getByPath: vi.fn(async (p: string) => {
    for (const e of mockRegistryEntries.values()) {
      if (e.path === p) return e;
    }
    return undefined;
  }),
  getByClaudeSessionId: vi.fn(async (sid: string) => {
    for (const e of mockRegistryEntries.values()) {
      if (e.claudeSessionId === sid) return e;
    }
    return undefined;
  }),
  getByOpencodeSessionId: vi.fn(async (sid: string) => {
    for (const e of mockRegistryEntries.values()) {
      if (e.opencodeSessionId === sid) return e;
    }
    return undefined;
  }),
  delete: vi.fn(async (id: string) => { mockRegistryEntries.delete(id); }),
  upsert: vi.fn(async (entry: any) => { mockRegistryEntries.set(entry.id ?? entry.path, entry); return entry; }),
  listAll: vi.fn(async () => [...mockRegistryEntries.values()]),
};

vi.mock('../../src/session-registry.js', () => ({
  getSessionRegistry: () => mockRegistry,
}));

vi.mock('../../src/config.js', () => ({
  config: {
    piAgentDir: '/tmp/test-pi-agent',
    claudeSessionDir: '/tmp/test-claude-sessions',
    antigravitySessionDir: '/tmp/test-antigravity-sessions',
    sessionRegistryPath: '/tmp/test-session-registry.json',
    webUiPrefsPath: '/tmp/test-web-ui-prefs.json',
    sessionAutoArchiveDays: 30,
    sessionCleanupDryRun: false,
    sessionRetentionMinDwellDays: 7,
  },
}));

function makeMultiSessionManager(unpinFn?: (id: string) => boolean) {
  return {
    unpinSession: vi.fn(unpinFn ?? (() => true)),
    getActiveSession: vi.fn(() => undefined),
  } as any;
}

function makeClaudeService() {
  return {
    unpinSession: vi.fn(() => true),
  } as any;
}

function makeOpenCodeService(statuses: any[] = []) {
  return {
    unpinSession: vi.fn(() => true),
    getSessionStatuses: vi.fn(() => statuses),
  } as any;
}

function makeAntigravityService() {
  return {
    unpinSession: vi.fn(() => true),
  } as any;
}

function makeDevinService() {
  return {
    unpinSession: vi.fn(() => true),
  } as any;
}

describe('SessionCleanupService', () => {
  let tmpDir: string;
  let prefsPath: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cleanup-test-'));
    prefsPath = path.join(tmpDir, 'prefs.json');
    mockRegistryEntries.clear();
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  async function writePrefs(prefs: Record<string, any>): Promise<void> {
    // Mirror the real substrate: legacy v1 input is migrated to v2 on disk so
    // the cleanup service (which reads v2) sees realistic data.
    const onDisk = isV2(prefs)
      ? prefs
      : migrateV1ToV2(prefs as V1Preferences, () => null, Date.now());
    await fs.writeFile(prefsPath, JSON.stringify(onDisk), 'utf-8');
  }

  async function readPrefs(): Promise<Record<string, any>> {
    try {
      const raw = JSON.parse(await fs.readFile(prefsPath, 'utf-8'));
      // Return v2 plus the derived legacy arrays so existing v1-style assertions
      // (pinnedSessionPaths / archivedSessionPaths) keep working.
      return isV2(raw) ? { ...raw, ...deriveLegacyArrays(raw) } : raw;
    } catch {
      return {};
    }
  }

  function makeService(opts?: {
    pinInactivityMs?: number;
    archiveRetentionMs?: number;
    requireArchiveRoot?: string;
    archiveHome?: string;
    dryRun?: boolean;
  }) {
    return new SessionCleanupService({
      pinInactivityMs: opts?.pinInactivityMs ?? 24 * 60 * 60 * 1000,
      archiveRetentionMs: opts?.archiveRetentionMs ?? 90 * 24 * 60 * 60 * 1000,
      deleteRequireArchiveRoot: opts?.requireArchiveRoot,
      deleteRequireArchiveHome: opts?.archiveHome,
      dryRun: opts?.dryRun,
      // Pre-funnel tests: stage-1 auto-archive disabled so its writes never
      // interfere with assertions written before the funnel existed.
      autoArchiveMs: 0,
      dryRun: false,
      retentionMinDwellMs: 7 * 24 * 60 * 60 * 1000,
      cleanupIntervalMs: 999999999,
      piSessionDir: path.join(tmpDir, 'pi-sessions'),
      claudeSessionDir: path.join(tmpDir, 'claude-sessions'),
      antigravitySessionDir: path.join(tmpDir, 'antigravity-sessions'),
      devinSessionDir: path.join(tmpDir, 'devin-sessions'),
    });
  }

  function bindAll(service: any, extra: { multi?: any; claude?: any; opencode?: any; antigravity?: any; devin?: any } = {}) {
    service.bindRuntimes({
      multiSessionManager: extra.multi ?? makeMultiSessionManager(),
      claudeService: extra.claude ?? makeClaudeService(),
      opencodeService: extra.opencode ?? makeOpenCodeService(),
      antigravityService: extra.antigravity ?? makeAntigravityService(),
      devinService: extra.devin ?? makeDevinService(),
    });
  }

  describe('auto-unpin after 24h inactivity', () => {
    it('should unpin a session inactive for more than 24h', async () => {
      const sessionId = 'old-pinned-session';
      const twentyFiveHoursAgo = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();

      await writePrefs({ pinnedSessionPaths: [sessionId], archivedSessionPaths: [] });
      mockRegistryEntries.set(sessionId, {
        id: sessionId, sdkType: 'pi', path: `/sessions/${sessionId}`,
        lastActivity: twentyFiveHoursAgo, status: 'idle',
      });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      expect(result.unpinned).toContain(sessionId);
      const prefs = await readPrefs();
      expect(prefs.pinnedSessionPaths).not.toContain(sessionId);
    });

    it('should NOT unpin a session still active within 24h', async () => {
      const sessionId = 'recent-pinned-session';
      const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();

      await writePrefs({ pinnedSessionPaths: [sessionId], archivedSessionPaths: [] });
      mockRegistryEntries.set(sessionId, {
        id: sessionId, sdkType: 'claude', path: `/claude/${sessionId}`,
        lastActivity: oneHourAgo, status: 'idle',
      });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      expect(result.unpinned).not.toContain(sessionId);
      const prefs = await readPrefs();
      expect(prefs.pinnedSessionPaths).toContain(sessionId);
    });

    it('should use in-memory lastActivity for Pi SDK sessions', async () => {
      const sessionId = 'in-memory-pi-session';
      await writePrefs({ pinnedSessionPaths: [sessionId], archivedSessionPaths: [] });

      const oldDate = new Date(Date.now() - 25 * 60 * 60 * 1000);
      const service = makeService();
      bindAll(service, {
        multi: {
          unpinSession: vi.fn(() => true),
          getActiveSession: vi.fn(() => ({ lastActivity: oldDate, pinned: true })),
        } as any,
      });

      const result = await service.runCleanup(prefsPath);

      expect(result.unpinned).toContain(sessionId);
    });

    it('should use in-memory lastActivity for OpenCode sessions', async () => {
      const sessionId = 'opencode-in-memory';
      await writePrefs({ pinnedSessionPaths: [sessionId], archivedSessionPaths: [] });

      const service = makeService();
      bindAll(service, {
        opencode: {
          unpinSession: vi.fn(() => true),
          getSessionStatuses: vi.fn(() => [{
            sessionId,
            status: 'idle',
            lastActivity: new Date(Date.now() - 25 * 60 * 60 * 1000),
            pinned: true,
          }]),
        } as any,
      });

      const result = await service.runCleanup(prefsPath);

      expect(result.unpinned).toContain(sessionId);
    });

    it('should handle no pinned sessions gracefully', async () => {
      await writePrefs({ pinnedSessionPaths: [], archivedSessionPaths: [] });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      expect(result.unpinned).toEqual([]);
      expect(result.deleted).toEqual([]);
    });

    it('should only unpin inactive sessions among multiple pinned', async () => {
      const oldSession = 'old-session';
      const recentSession = 'recent-session';

      await writePrefs({ pinnedSessionPaths: [oldSession, recentSession], archivedSessionPaths: [] });
      mockRegistryEntries.set(oldSession, {
        id: oldSession, sdkType: 'pi', path: `/sessions/${oldSession}`,
        lastActivity: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(), status: 'idle',
      });
      mockRegistryEntries.set(recentSession, {
        id: recentSession, sdkType: 'pi', path: `/sessions/${recentSession}`,
        lastActivity: new Date(Date.now() - 60 * 60 * 1000).toISOString(), status: 'idle',
      });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      expect(result.unpinned).toContain(oldSession);
      expect(result.unpinned).not.toContain(recentSession);

      const prefs = await readPrefs();
      expect(prefs.pinnedSessionPaths).toContain(recentSession);
      expect(prefs.pinnedSessionPaths).not.toContain(oldSession);
    });

    it('should unpin across all three runtimes', async () => {
      const sessionId = 'multi-runtime-unpin';
      await writePrefs({ pinnedSessionPaths: [sessionId], archivedSessionPaths: [] });
      mockRegistryEntries.set(sessionId, {
        id: sessionId, sdkType: 'pi', path: `/sessions/${sessionId}`,
        lastActivity: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(), status: 'idle',
      });

      const multi = makeMultiSessionManager();
      const claude = makeClaudeService();
      const opencode = makeOpenCodeService();

      const service = makeService();
      service.bindRuntimes({ multiSessionManager: multi, claudeService: claude, opencodeService: opencode });

      await service.runCleanup(prefsPath);

      expect(multi.unpinSession).toHaveBeenCalledWith(sessionId);
      expect(claude.unpinSession).toHaveBeenCalledWith(sessionId);
      expect(opencode.unpinSession).toHaveBeenCalledWith(sessionId);
    });
  });

  describe('auto-delete archived sessions after 3 months', () => {
    it('should delete a Pi session directory archived for more than 90 days', async () => {
      const sessionId = 'old-archived-pi';
      const sessionDir = path.join(tmpDir, 'pi-sessions', sessionId);
      await fs.mkdir(sessionDir, { recursive: true });
      await fs.writeFile(path.join(sessionDir, 'test.jsonl'), 'test', 'utf-8');

      await writePrefs({ archivedSessionPaths: [sessionId], pinnedSessionPaths: [] });
      mockRegistryEntries.set(sessionId, {
        id: sessionId, sdkType: 'pi', path: sessionDir,
        lastActivity: new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString(), status: 'idle',
      });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      expect(result.deleted).toContain(sessionId);
      const prefs = await readPrefs();
      expect(prefs.archivedSessionPaths).not.toContain(sessionId);
      await expect(fs.stat(sessionDir)).rejects.toThrow();
    });

    it('should delete a Claude session JSONL file', async () => {
      const sessionId = 'old-claude-archived';
      const claudeDir = path.join(tmpDir, 'claude-sessions');
      await fs.mkdir(claudeDir, { recursive: true });
      const jsonlFile = path.join(claudeDir, `${sessionId}.jsonl`);
      await fs.writeFile(jsonlFile, 'test-data', 'utf-8');

      await writePrefs({ archivedSessionPaths: [sessionId], pinnedSessionPaths: [] });
      mockRegistryEntries.set(sessionId, {
        id: sessionId, sdkType: 'claude', path: jsonlFile,
        lastActivity: new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString(), status: 'idle',
      });

      const service = makeService({ archiveRetentionMs: 90 * 24 * 60 * 60 * 1000 });
      service.bindRuntimes({
        multiSessionManager: makeMultiSessionManager(),
        claudeService: makeClaudeService(),
        opencodeService: makeOpenCodeService(),
      });

      const result = await service.runCleanup(prefsPath);

      expect(result.deleted).toContain(sessionId);
      await expect(fs.stat(jsonlFile)).rejects.toThrow();
    });

    it('should NOT delete an archived session within 90 days', async () => {
      const sessionId = 'recent-archived';
      await writePrefs({ archivedSessionPaths: [sessionId], pinnedSessionPaths: [] });
      mockRegistryEntries.set(sessionId, {
        id: sessionId, sdkType: 'opencode', path: sessionId,
        lastActivity: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(), status: 'idle',
      });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      expect(result.deleted).not.toContain(sessionId);
      const prefs = await readPrefs();
      expect(prefs.archivedSessionPaths).toContain(sessionId);
    });

    it('should NOT delete sessions that are not archived', async () => {
      const sessionId = 'not-archived-old';
      await writePrefs({ archivedSessionPaths: [], pinnedSessionPaths: [] });
      mockRegistryEntries.set(sessionId, {
        id: sessionId, sdkType: 'pi', path: `/sessions/${sessionId}`,
        lastActivity: new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString(), status: 'idle',
      });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      expect(result.deleted).not.toContain(sessionId);
    });

    it('should clean up stale archived entries with no registry entry and no files on disk', async () => {
      const ghostSession = 'ghost-no-registry-no-files';
      await writePrefs({ archivedSessionPaths: [ghostSession], pinnedSessionPaths: [] });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      expect(result.deleted).toContain(ghostSession);
      const prefs = await readPrefs();
      expect(prefs.archivedSessionPaths).not.toContain(ghostSession);
    });

    it('should NOT remove archived entries not in registry if files still exist on disk', async () => {
      const piSessionDir = path.join(tmpDir, 'pi-sessions', '--root-test--');
      await fs.mkdir(piSessionDir, { recursive: true });
      const sessionFile = path.join(piSessionDir, '2026-01-01T00-00-00-000Z_test.jsonl');
      await fs.writeFile(sessionFile, 'test', 'utf-8');

      await writePrefs({ archivedSessionPaths: [sessionFile], pinnedSessionPaths: [] });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      expect(result.deleted).not.toContain(sessionFile);
      const prefs = await readPrefs();
      expect(prefs.archivedSessionPaths).toContain(sessionFile);
    });

    it('should also remove from pinnedSessionPaths when deleting', async () => {
      const sessionId = 'pinned-and-archived-old';
      await writePrefs({ archivedSessionPaths: [sessionId], pinnedSessionPaths: [sessionId] });
      mockRegistryEntries.set(sessionId, {
        id: sessionId, sdkType: 'opencode', path: sessionId,
        lastActivity: new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString(), status: 'idle',
      });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      expect(result.deleted).toContain(sessionId);
      const prefs = await readPrefs();
      expect(prefs.archivedSessionPaths).not.toContain(sessionId);
      expect(prefs.pinnedSessionPaths).not.toContain(sessionId);
    });

    it('should report errors when deletion fails', async () => {
      const sessionId = 'error-deletion';
      await writePrefs({ archivedSessionPaths: [sessionId], pinnedSessionPaths: [] });
      mockRegistryEntries.set(sessionId, {
        id: sessionId, sdkType: 'pi', path: '/nonexistent/path',
        lastActivity: new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString(), status: 'idle',
      });

      const { getSessionRegistry } = await import('../../src/session-registry.js');
      const origDelete = getSessionRegistry().delete;
      getSessionRegistry().delete = vi.fn(async () => { throw new Error('Registry delete failed'); });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.errors[0].sessionId).toBe(sessionId);

      getSessionRegistry().delete = origDelete;
    });

    it('should handle OpenCode sessions (no local files to delete)', async () => {
      const sessionId = 'old-opencode-archived';
      await writePrefs({ archivedSessionPaths: [sessionId], pinnedSessionPaths: [] });
      mockRegistryEntries.set(sessionId, {
        id: sessionId, sdkType: 'opencode', path: sessionId,
        lastActivity: new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString(), status: 'idle',
      });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      expect(result.deleted).toContain(sessionId);
      expect(result.errors).toEqual([]);
    });
  });

  describe('combined scenarios', () => {
    it('should handle both unpin and delete in the same run', async () => {
      const oldPinned = 'old-pinned';
      const oldArchived = 'old-archived';
      const recentPinned = 'recent-pinned';

      await writePrefs({
        pinnedSessionPaths: [oldPinned, recentPinned],
        archivedSessionPaths: [oldArchived],
      });

      mockRegistryEntries.set(oldPinned, {
        id: oldPinned, sdkType: 'pi', path: `/sessions/${oldPinned}`,
        lastActivity: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(), status: 'idle',
      });
      mockRegistryEntries.set(recentPinned, {
        id: recentPinned, sdkType: 'pi', path: `/sessions/${recentPinned}`,
        lastActivity: new Date(Date.now() - 60 * 60 * 1000).toISOString(), status: 'idle',
      });
      mockRegistryEntries.set(oldArchived, {
        id: oldArchived, sdkType: 'opencode', path: oldArchived,
        lastActivity: new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString(), status: 'idle',
      });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      expect(result.unpinned).toContain(oldPinned);
      expect(result.unpinned).not.toContain(recentPinned);
      expect(result.deleted).toContain(oldArchived);
    });
  });

  describe('start/stop lifecycle', () => {
    it('should start and stop cleanly', () => {
      const service = makeService();
      service.start();
      service.stop();
    });

    it('should not start twice', () => {
      const service = makeService();
      service.start();
      service.start();
      service.stop();
    });

    it('should be safe to stop without starting', () => {
      const service = makeService();
      service.stop();
    });
  });

  describe('defaults', () => {
    it('should export correct default constants', async () => {
      const { DEFAULT_PIN_INACTIVITY_MS: pinMs, DEFAULT_ARCHIVE_RETENTION_MS: archMs } = await import('../../src/session-cleanup.js');
      expect(pinMs).toBe(24 * 60 * 60 * 1000);
      expect(archMs).toBe(90 * 24 * 60 * 60 * 1000);
    });
  });

  describe('robustness', () => {
    it('should write prefs only once after batch-deleting multiple sessions', async () => {
      const ids = ['batch-1', 'batch-2', 'batch-3'];
      await writePrefs({
        archivedSessionPaths: ids,
        pinnedSessionPaths: [],
      });

      for (const id of ids) {
        mockRegistryEntries.set(id, {
          id, sdkType: 'opencode', path: id,
          lastActivity: new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString(), status: 'idle',
        });
      }

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      expect(result.deleted).toHaveLength(3);

      const prefs = await readPrefs();
      expect(prefs.archivedSessionPaths).toEqual([]);
    });

    it('should preserve non-deleted archived sessions during batch delete', async () => {
      const oldId = 'batch-old';
      const recentId = 'batch-recent';
      await writePrefs({
        archivedSessionPaths: [oldId, recentId],
        pinnedSessionPaths: [],
      });

      mockRegistryEntries.set(oldId, {
        id: oldId, sdkType: 'opencode', path: oldId,
        lastActivity: new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString(), status: 'idle',
      });
      mockRegistryEntries.set(recentId, {
        id: recentId, sdkType: 'opencode', path: recentId,
        lastActivity: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(), status: 'idle',
      });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      expect(result.deleted).toEqual([oldId]);
      const prefs = await readPrefs();
      expect(prefs.archivedSessionPaths).toEqual([recentId]);
    });

    it('hard-deletes the metadata record of a purged session (no leaked husk)', async () => {
      // Regression: a retention delete must remove the whole v2 record, not just
      // clear its fields. A cleared-but-present `{updatedAt, legacyKey}` husk would
      // leak one dead entry per pass forever and bloat the prefs file.
      const oldId = 'husk-old';
      const recentId = 'husk-recent';
      await writePrefs({ archivedSessionPaths: [oldId, recentId], pinnedSessionPaths: [] });
      mockRegistryEntries.set(oldId, {
        id: oldId, sdkType: 'opencode', path: oldId,
        lastActivity: new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString(), status: 'idle',
      });
      mockRegistryEntries.set(recentId, {
        id: recentId, sdkType: 'opencode', path: recentId,
        lastActivity: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(), status: 'idle',
      });

      const service = makeService();
      bindAll(service);
      await service.runCleanup(prefsPath);

      const prefs = await readPrefs();
      // The purged session's record is gone entirely — not a husk.
      expect(prefs.sessions['unknown:husk-old']).toBeUndefined();
      // The surviving session's record is untouched.
      expect(prefs.sessions['unknown:husk-recent']?.archived).toBe(true);
    });

    it('should not lose prefs data when a deletion errors mid-batch', async () => {
      const okId = 'batch-ok';
      const errId = 'batch-err';
      const keepId = 'batch-keep';
      await writePrefs({
        archivedSessionPaths: [okId, errId, keepId],
        pinnedSessionPaths: [],
      });

      mockRegistryEntries.set(okId, {
        id: okId, sdkType: 'opencode', path: okId,
        lastActivity: new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString(), status: 'idle',
      });
      mockRegistryEntries.set(errId, {
        id: errId, sdkType: 'pi', path: '/nonexistent/dir',
        lastActivity: new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString(), status: 'idle',
      });
      mockRegistryEntries.set(keepId, {
        id: keepId, sdkType: 'opencode', path: keepId,
        lastActivity: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(), status: 'idle',
      });

      const { getSessionRegistry } = await import('../../src/session-registry.js');
      const origDelete = getSessionRegistry().delete;
      let deleteCallCount = 0;
      getSessionRegistry().delete = vi.fn(async (id: string) => {
        deleteCallCount++;
        if (id === errId) throw new Error('Registry delete failed');
        mockRegistryEntries.delete(id);
      });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      getSessionRegistry().delete = origDelete;

      expect(result.deleted).toContain(okId);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0].sessionId).toBe(errId);

      const prefs = await readPrefs();
      expect(prefs.archivedSessionPaths).toContain(errId);
      expect(prefs.archivedSessionPaths).toContain(keepId);
      expect(prefs.archivedSessionPaths).not.toContain(okId);
    });
  });

  describe('antigravity cleanup', () => {
    it('should delete archived Antigravity session JSONL and agy logs', async () => {
      const sessionId = 'old-antigravity-archived';
      const agDir = path.join(tmpDir, 'antigravity-sessions');
      const logsDir = path.join(agDir, 'agy-logs');
      await fs.mkdir(logsDir, { recursive: true });

      const jsonlFile = path.join(agDir, `${sessionId}.jsonl`);
      const logFile = path.join(logsDir, `${sessionId}-1780000000000-abc.log`);
      const otherLogFile = path.join(logsDir, 'other-session-1780000000000-abc.log');
      await fs.writeFile(jsonlFile, 'turn\n', 'utf-8');
      await fs.writeFile(logFile, 'agy output', 'utf-8');
      await fs.writeFile(otherLogFile, 'other output', 'utf-8');

      await writePrefs({ archivedSessionPaths: [sessionId], pinnedSessionPaths: [] });
      mockRegistryEntries.set(sessionId, {
        id: sessionId, sdkType: 'antigravity', path: sessionId,
        lastActivity: new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString(), status: 'idle',
      });

      const antigravity = makeAntigravityService();
      const service = makeService();
      bindAll(service, { antigravity });

      const result = await service.runCleanup(prefsPath);

      expect(result.deleted).toContain(sessionId);
      await expect(fs.stat(jsonlFile)).rejects.toThrow();
      await expect(fs.stat(logFile)).rejects.toThrow();
      await expect(fs.stat(otherLogFile)).resolves.toBeDefined();
      expect(antigravity.unpinSession).toHaveBeenCalledWith(sessionId);
      const prefs = await readPrefs();
      expect(prefs.archivedSessionPaths).not.toContain(sessionId);
    });

    it('should delete archived Antigravity session even when logs dir is missing', async () => {
      const sessionId = 'old-antigravity-no-logs';
      const agDir = path.join(tmpDir, 'antigravity-sessions');
      await fs.mkdir(agDir, { recursive: true });

      const jsonlFile = path.join(agDir, `${sessionId}.jsonl`);
      await fs.writeFile(jsonlFile, 'turn\n', 'utf-8');

      await writePrefs({ archivedSessionPaths: [sessionId], pinnedSessionPaths: [] });
      mockRegistryEntries.set(sessionId, {
        id: sessionId, sdkType: 'antigravity', path: sessionId,
        lastActivity: new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString(), status: 'idle',
      });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      expect(result.deleted).toContain(sessionId);
      await expect(fs.stat(jsonlFile)).rejects.toThrow();
    });
  });

  describe('devin cleanup', () => {
    it('review fix 6: deletes an archived Devin session JSONL and unpins via the devin service', async () => {
      const sessionId = 'old-devin-archived';
      const devinDir = path.join(tmpDir, 'devin-sessions');
      await fs.mkdir(devinDir, { recursive: true });

      const jsonlFile = path.join(devinDir, `${sessionId}.jsonl`);
      await fs.writeFile(jsonlFile, 'turn\n', 'utf-8');

      await writePrefs({ archivedSessionPaths: [sessionId], pinnedSessionPaths: [] });
      mockRegistryEntries.set(sessionId, {
        id: sessionId, sdkType: 'devin', path: sessionId,
        lastActivity: new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString(), status: 'idle',
      });

      const devin = makeDevinService();
      const service = makeService();
      bindAll(service, { devin });

      const result = await service.runCleanup(prefsPath);

      expect(result.deleted).toContain(sessionId);
      await expect(fs.stat(jsonlFile)).rejects.toThrow();
      expect(devin.unpinSession).toHaveBeenCalledWith(sessionId);
      const prefs = await readPrefs();
      expect(prefs.archivedSessionPaths).not.toContain(sessionId);
    });

    it('review fix 6: tolerates a missing Devin session file when deleting the archived record', async () => {
      const sessionId = 'old-devin-no-file';
      await writePrefs({ archivedSessionPaths: [sessionId], pinnedSessionPaths: [] });
      mockRegistryEntries.set(sessionId, {
        id: sessionId, sdkType: 'devin', path: sessionId,
        lastActivity: new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString(), status: 'idle',
      });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);
      expect(result.deleted).toContain(sessionId);
      expect(result.errors).toEqual([]);
    });
  });

  describe('pi path mismatch cleanup', () => {
    it('should delete archived Pi file path based on file mtime even when inside an active directory', async () => {
      const sessionDir = path.join(tmpDir, 'pi-sessions', '--root--');
      const sessionFile = path.join(sessionDir, '2026-03-01T00-00-00-000Z_old.jsonl');
      await fs.mkdir(sessionDir, { recursive: true });
      await fs.writeFile(sessionFile, '{"type":"session","id":"pi-session-id"}\n', 'utf-8');
      const oldMtime = new Date(Date.now() - 95 * 24 * 60 * 60 * 1000);
      await fs.utimes(sessionFile, oldMtime, oldMtime);

      // Registry stores the directory with a recent lastActivity (other sessions
      // in the same cwd are still active). The archived file itself is old.
      const dirEntryId = 'pi-dir-entry';
      mockRegistryEntries.set(dirEntryId, {
        id: dirEntryId,
        sdkType: 'pi',
        path: sessionDir,
        lastActivity: new Date().toISOString(),
        status: 'idle',
      });

      // UI archive stores the full file path
      await writePrefs({ archivedSessionPaths: [sessionFile], pinnedSessionPaths: [] });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      expect(result.deleted).toContain(sessionFile);
      await expect(fs.stat(sessionFile)).rejects.toThrow();
      const prefs = await readPrefs();
      expect(prefs.archivedSessionPaths).not.toContain(sessionFile);
    });

    it('should delete orphan archived Pi file with no registry entry when file mtime is old', async () => {
      const sessionDir = path.join(tmpDir, 'pi-sessions', '--root--');
      const sessionFile = path.join(sessionDir, '2026-03-01T00-00-00-000Z_orphan.jsonl');
      await fs.mkdir(sessionDir, { recursive: true });
      await fs.writeFile(sessionFile, '{"type":"session","id":"orphan"}\n', 'utf-8');
      // Set mtime to >90 days ago
      const oldMtime = new Date(Date.now() - 95 * 24 * 60 * 60 * 1000);
      await fs.utimes(sessionFile, oldMtime, oldMtime);

      await writePrefs({ archivedSessionPaths: [sessionFile], pinnedSessionPaths: [] });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      expect(result.deleted).toContain(sessionFile);
      await expect(fs.stat(sessionFile)).rejects.toThrow();
      const prefs = await readPrefs();
      expect(prefs.archivedSessionPaths).not.toContain(sessionFile);
    });

    it('should NOT delete orphan archived Pi file when file mtime is recent', async () => {
      const sessionDir = path.join(tmpDir, 'pi-sessions', '--root--');
      const sessionFile = path.join(sessionDir, '2026-06-01T00-00-00-000Z_recent.jsonl');
      await fs.mkdir(sessionDir, { recursive: true });
      await fs.writeFile(sessionFile, '{"type":"session","id":"recent"}\n', 'utf-8');

      await writePrefs({ archivedSessionPaths: [sessionFile], pinnedSessionPaths: [] });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      expect(result.deleted).not.toContain(sessionFile);
      await expect(fs.stat(sessionFile)).resolves.toBeDefined();
      const prefs = await readPrefs();
      expect(prefs.archivedSessionPaths).toContain(sessionFile);
    });
  });

  describe('orphan runtime file cleanup', () => {
    it('should delete orphan archived Claude JSONL file with no registry entry when mtime is old', async () => {
      const sessionId = 'orphan-claude-old';
      const claudeDir = path.join(tmpDir, 'claude-sessions');
      await fs.mkdir(claudeDir, { recursive: true });
      const jsonlFile = path.join(claudeDir, `${sessionId}.jsonl`);
      await fs.writeFile(jsonlFile, 'claude data', 'utf-8');
      const oldMtime = new Date(Date.now() - 95 * 24 * 60 * 60 * 1000);
      await fs.utimes(jsonlFile, oldMtime, oldMtime);

      await writePrefs({ archivedSessionPaths: [sessionId], pinnedSessionPaths: [] });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      expect(result.deleted).toContain(sessionId);
      await expect(fs.stat(jsonlFile)).rejects.toThrow();
      const prefs = await readPrefs();
      expect(prefs.archivedSessionPaths).not.toContain(sessionId);
    });

    it('should delete orphan archived Antigravity JSONL file with no registry entry when mtime is old', async () => {
      const sessionId = 'orphan-antigravity-old';
      const agDir = path.join(tmpDir, 'antigravity-sessions');
      await fs.mkdir(agDir, { recursive: true });
      const jsonlFile = path.join(agDir, `${sessionId}.jsonl`);
      await fs.writeFile(jsonlFile, 'turn', 'utf-8');
      const oldMtime = new Date(Date.now() - 95 * 24 * 60 * 60 * 1000);
      await fs.utimes(jsonlFile, oldMtime, oldMtime);

      await writePrefs({ archivedSessionPaths: [sessionId], pinnedSessionPaths: [] });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      expect(result.deleted).toContain(sessionId);
      await expect(fs.stat(jsonlFile)).rejects.toThrow();
      const prefs = await readPrefs();
      expect(prefs.archivedSessionPaths).not.toContain(sessionId);
    });

    it('should clean stale archived entries whose files are already gone', async () => {
      const ghostPi = '/nonexistent/pi-session.jsonl';
      const ghostClaude = 'ghost-claude-id';
      await writePrefs({ archivedSessionPaths: [ghostPi, ghostClaude], pinnedSessionPaths: [] });

      const service = makeService();
      bindAll(service);

      const result = await service.runCleanup(prefsPath);

      expect(result.deleted).toContain(ghostPi);
      expect(result.deleted).toContain(ghostClaude);
      const prefs = await readPrefs();
      expect(prefs.archivedSessionPaths).toEqual([]);
    });
  });
});

/**
 * Auto-archive funnel (2026-08-21 rate-limit/hygiene incident follow-up).
 *
 * Two-stage design agreed with the operator:
 *   stage 1 (reversible): auto-archive sessions idle > autoArchiveMs
 *   stage 2 (destructive): existing 90-day retention delete, now gated by a
 *   minimum dwell time in the archived state so freshly auto-archived sessions
 *   get a grace period before becoming deletable.
 * Dry-run is the default production mode until counts are reviewed.
 */
describe('auto-archive funnel', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const iso = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString();
  let tmpDir: string;
  let prefsPath: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cleanup-funnel-'));
    prefsPath = path.join(tmpDir, 'prefs.json');
    mockRegistryEntries.clear();
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  async function readPrefs(): Promise<Record<string, any>> {
    try {
      const raw = JSON.parse(await fs.readFile(prefsPath, 'utf-8'));
      return { ...raw, ...deriveLegacyArrays(raw) };
    } catch {
      return {};
    }
  }

  function makeFunnelService(opts: { autoArchiveMs?: number; dryRun?: boolean; retentionMinDwellMs?: number; archiveRetentionMs?: number; pinInactivityMs?: number } = {}) {
    return new SessionCleanupService({
      pinInactivityMs: opts.pinInactivityMs ?? 24 * 60 * 60 * 1000,
      cleanupIntervalMs: 999999999,
      piSessionDir: path.join(tmpDir, 'pi-sessions'),
      claudeSessionDir: path.join(tmpDir, 'claude-sessions'),
      antigravitySessionDir: path.join(tmpDir, 'antigravity-sessions'),
      autoArchiveMs: opts.autoArchiveMs ?? 30 * DAY,
      dryRun: opts.dryRun ?? false,
      retentionMinDwellMs: opts.retentionMinDwellMs ?? 7 * DAY,
      archiveRetentionMs: opts.archiveRetentionMs ?? 90 * DAY,
    });
  }

  async function writeV2Prefs(sessions: Record<string, any>): Promise<void> {
    await fs.writeFile(prefsPath, JSON.stringify({ version: 2, sessions }), 'utf-8');
  }

  it('auto-archives idle unpinned sessions past the threshold (stage 1)', async () => {
    mockRegistryEntries.set('stale-a', { id: 'stale-a', sdkType: 'claude', path: '/claude/stale-a', lastActivity: iso(40), status: 'idle' });
    await writeV2Prefs({});

    const result = await makeFunnelService().runCleanup(prefsPath);

    expect(result.autoArchived).toContain('/claude/stale-a');
    expect(result.deleted).not.toContain('/claude/stale-a'); // 40d < 90d retention
    const prefs = await readPrefs();
    const rec = Object.values(prefs.sessions as Record<string, any>).find((r) => r.legacyKey === '/claude/stale-a');
    expect(rec?.archived).toBe(true);
    expect(typeof rec?.archivedAt).toBe('number');
  });

  it('does not auto-archive recent sessions or pinned ones', async () => {
    mockRegistryEntries.set('recent-b', { id: 'recent-b', sdkType: 'claude', path: '/claude/recent-b', lastActivity: iso(1), status: 'idle' });
    mockRegistryEntries.set('old-pinned', { id: 'old-pinned', sdkType: 'claude', path: '/claude/old-pinned', lastActivity: iso(200), status: 'idle' });
    // pinInactivityMs huge: the auto-unpin pass runs before auto-archive, so
    // without this the stale pin would be released and the session archived
    // in the same pass — correct funnel behaviour, but not what this test
    // asserts (that currently-pinned sessions are skipped).
    await writeV2Prefs({ 'claude:/claude/old-pinned': { pinned: true, legacyKey: '/claude/old-pinned', updatedAt: Date.now() } });

    const result = await makeFunnelService({ pinInactivityMs: 100 * 365 * DAY }).runCleanup(prefsPath);

    expect(result.autoArchived).toEqual([]);
    const prefs = await readPrefs();
    const recs = prefs.sessions as Record<string, any>;
    expect(Object.values(recs).filter((r) => r.archived)).toHaveLength(0);
    expect(recs['claude:/claude/old-pinned']?.pinned).toBe(true);
  });

  it('dry-run reports would-archive AND would-delete counts but mutates nothing', async () => {
    mockRegistryEntries.set('idle-40d', { id: 'idle-40d', sdkType: 'claude', path: '/claude/idle-40d', lastActivity: iso(40), status: 'idle' });
    mockRegistryEntries.set('ancient', { id: 'ancient', sdkType: 'claude', path: '/claude/ancient', lastActivity: iso(200), status: 'idle' });
    await writeV2Prefs({
      // Already archived long ago and past dwell → deletion candidate.
      'claude:/claude/ancient': { archived: true, archivedAt: Date.now() - 10 * DAY, legacyKey: '/claude/ancient', updatedAt: Date.now() - 10 * DAY },
    });
    const before = await fs.readFile(prefsPath, 'utf-8');

    const result = await makeFunnelService({ dryRun: true }).runCleanup(prefsPath);

    expect(result.wouldArchive).toContain('/claude/idle-40d');
    expect(result.wouldDelete).toContain('/claude/ancient');
    expect(result.autoArchived).toEqual([]);
    expect(result.deleted).toEqual([]);
    expect(await fs.readFile(prefsPath, 'utf-8')).toBe(before); // byte-identical
  });

  it('retention delete honours minimum dwell time in archived state (grace period)', async () => {
    mockRegistryEntries.set('dwelled', { id: 'dwelled', sdkType: 'claude', path: '/claude/dwelled', lastActivity: iso(120), status: 'idle' });
    mockRegistryEntries.set('fresharch', { id: 'fresharch', sdkType: 'claude', path: '/claude/fresharch', lastActivity: iso(120), status: 'idle' });
    mockRegistryEntries.set('legacyrec', { id: 'legacyrec', sdkType: 'claude', path: '/claude/legacyrec', lastActivity: iso(120), status: 'idle' });
    await writeV2Prefs({
      // Archived 8 days ago, past 7-day dwell + 90-day retention → deletable.
      'claude:/claude/dwelled': { archived: true, archivedAt: Date.now() - 8 * DAY, legacyKey: '/claude/dwelled', updatedAt: Date.now() - 8 * DAY },
      // Archived 2 days ago: old rules would delete it immediately; dwell gate must protect it.
      'claude:/claude/fresharch': { archived: true, archivedAt: Date.now() - 2 * DAY, legacyKey: '/claude/fresharch', updatedAt: Date.now() - 2 * DAY },
      // Legacy record with no archivedAt: fall back to updatedAt for dwell.
      'claude:/claude/legacyrec': { archived: true, legacyKey: '/claude/legacyrec', updatedAt: Date.now() - 8 * DAY },
    });

    const result = await makeFunnelService({ dryRun: false }).runCleanup(prefsPath);

    expect(result.deleted).toContain('/claude/dwelled');
    expect(result.deleted).toContain('/claude/legacyrec');
    expect(result.deleted).not.toContain('/claude/fresharch'); // grace period
  });

  it("auto-archiving does not make a session deletable on the same pass (operator's no-grace-period concern)", async () => {
    mockRegistryEntries.set('ancient-idle', { id: 'ancient-idle', sdkType: 'claude', path: '/claude/ancient-idle', lastActivity: iso(150), status: 'idle' });
    await writeV2Prefs({});

    const result = await makeFunnelService({ dryRun: false }).runCleanup(prefsPath);

    expect(result.autoArchived).toContain('/claude/ancient-idle');
    expect(result.deleted).not.toContain('/claude/ancient-idle'); // dwell starts now
  });

  it('autoArchiveMs=0 disables stage 1 entirely', async () => {
    mockRegistryEntries.set('stale-z', { id: 'stale-z', sdkType: 'claude', path: '/claude/stale-z', lastActivity: iso(400), status: 'idle' });
    await writeV2Prefs({});

    const result = await makeFunnelService({ autoArchiveMs: 0 }).runCleanup(prefsPath);

    expect(result.autoArchived).toEqual([]);
  });
});


/**
 * Delete guard (owner, 13 Nov 2026): before SessionCleanup removes a session's runtime file, the
 * jev hardlink archive must hold that file. Otherwise the deletion is skipped for this pass, the
 * registry entry and the prefs record are kept, and `[SessionCleanup] not archived yet: <id>` is
 * logged. With SESSION_DELETE_REQUIRE_ARCHIVE_ROOT unset nothing changes.
 *
 * The archive mirrors the home layout (jev-session-eval's archive.py hardlinks each transcript to
 * <archive root>/<home-relative path>), so a pass with the guard configured needs both the archive
 * root and the home it mirrors.
 */
describe('delete guard: never delete what the jev archive does not hold', () => {
  let tmpDir: string;
  let prefsPath: string;
  let archiveRoot: string;
  const DAY = 24 * 60 * 60 * 1000;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cleanup-guard-'));
    prefsPath = path.join(tmpDir, 'prefs.json');
    archiveRoot = path.join(tmpDir, 'jev-archive');
    mockRegistryEntries.clear();
    vi.clearAllMocks();
  });

  afterEach(async () => {
    delete process.env.SESSION_DELETE_REQUIRE_ARCHIVE_ROOT;
    delete process.env.SESSION_ARCHIVE_ROOT;
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  async function writeV1Prefs(prefs: Record<string, any>): Promise<void> {
    const onDisk = isV2(prefs) ? prefs : migrateV1ToV2(prefs as V1Preferences, () => null, Date.now());
    await fs.writeFile(prefsPath, JSON.stringify(onDisk), 'utf-8');
  }

  async function readPrefs(): Promise<Record<string, any>> {
    const raw = JSON.parse(await fs.readFile(prefsPath, 'utf-8'));
    return isV2(raw) ? { ...raw, ...deriveLegacyArrays(raw) } : raw;
  }

  function service(opts: { requireArchiveRoot?: string | null; dryRun?: boolean } = {}) {
    return new SessionCleanupService({
      pinInactivityMs: 24 * 60 * 60 * 1000,
      archiveRetentionMs: 90 * DAY,
      autoArchiveMs: 0,
      dryRun: opts.dryRun ?? false,
      retentionMinDwellMs: 7 * DAY,
      cleanupIntervalMs: 999999999,
      piSessionDir: path.join(tmpDir, 'pi-sessions'),
      claudeSessionDir: path.join(tmpDir, 'claude-sessions'),
      antigravitySessionDir: path.join(tmpDir, 'antigravity-sessions'),
      devinSessionDir: path.join(tmpDir, 'devin-sessions'),
      deleteRequireArchiveRoot: opts.requireArchiveRoot === undefined ? archiveRoot : (opts.requireArchiveRoot ?? undefined),
      deleteRequireArchiveHome: tmpDir,
    });
  }

  function bind(svc: any) {
    svc.bindRuntimes({
      multiSessionManager: makeMultiSessionManager(),
      claudeService: makeClaudeService(),
      opencodeService: makeOpenCodeService(),
      antigravityService: makeAntigravityService(),
      devinService: makeDevinService(),
    });
  }

  /** An old (past retention) pi session file plus its archived state. */
  async function oldPiSession(name = '2026-06-01T00-00-00-000Z_guard.jsonl'): Promise<string> {
    const dir = path.join(tmpDir, 'pi-sessions', '--root--');
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, name);
    await fs.writeFile(file, '{"type":"session","id":"guard"}\n', 'utf-8');
    const old = new Date(Date.now() - 95 * DAY);
    await fs.utimes(file, old, old);
    await writeV1Prefs({ archivedSessionPaths: [file], pinnedSessionPaths: [] });
    return file;
  }

  /** The archive copy jev would have made: a hardlink at the home-relative path. */
  async function archiveCopy(file: string): Promise<string> {
    const dest = path.join(archiveRoot, path.relative(tmpDir, file));
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.link(file, dest);
    return dest;
  }

  it('deletes a session whose runtime file the archive holds (hardlink, same inode)', async () => {
    const file = await oldPiSession();
    const dest = await archiveCopy(file);
    const svc = service();
    bind(svc);

    const result = await svc.runCleanup(prefsPath);

    expect(result.deleted).toContain(file);
    expect(result.skippedUnarchived).toEqual([]);
    await expect(fs.stat(file)).rejects.toThrow();
    await expect(fs.stat(dest)).resolves.toBeDefined();   // the archive keeps the data
    const prefs = await readPrefs();
    expect(prefs.archivedSessionPaths).not.toContain(file);
  });

  it('keeps a session the archive has never seen, and logs it', async () => {
    const file = await oldPiSession();
    const records: any[] = [];
    setLogTap((r) => records.push(r));
    const svc = service();
    bind(svc);

    try {
      const result = await svc.runCleanup(prefsPath);

      expect(result.deleted).not.toContain(file);
      expect(result.skippedUnarchived).toContain(file);
      expect(result.errors).toEqual([]);
      await expect(fs.stat(file)).resolves.toBeDefined();
      // the registry entry and the prefs record survive for the next pass
      expect((await readPrefs()).archivedSessionPaths).toContain(file);
      const line = records.find((r) => String(r.msg).includes('not archived yet'));
      expect(line).toBeDefined();
      expect(line.component).toBe('SessionCleanup');
      expect(String(line.msg)).toContain(`not archived yet: ${file}`);
    } finally {
      setLogTap(null);
    }
  });

  it('keeps a Claude copy the archive does not hold, and its registry entry', async () => {
    const id = 'old-claude-guard';
    const dir = path.join(tmpDir, 'claude-sessions');
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${id}.jsonl`);
    await fs.writeFile(file, '{"type":"user","content":"hi"}\n', 'utf-8');
    const old = new Date(Date.now() - 95 * DAY);
    await fs.utimes(file, old, old);
    await writeV1Prefs({ archivedSessionPaths: [file], pinnedSessionPaths: [] });
    mockRegistryEntries.set(id, { id, sdkType: 'claude', path: file, lastActivity: old.toISOString(), status: 'idle' });
    const svc = service();
    bind(svc);

    const result = await svc.runCleanup(prefsPath);

    expect(result.skippedUnarchived).toContain(file);
    await expect(fs.stat(file)).resolves.toBeDefined();
    expect(mockRegistryEntries.has(id)).toBe(true);
  });

  it('refuses an archive copy that is older than a rewritten live file', async () => {
    const file = await oldPiSession();
    const dest = await archiveCopy(file);
    // the session was appended to after the snapshot: atomic rewrite → new inode, newer, larger
    const tmp = `${file}.new`;
    await fs.writeFile(tmp, '{"type":"session","id":"guard"}\n' + 'x'.repeat(200), 'utf-8');
    await fs.rename(tmp, file);
    const old = new Date(Date.now() - 95 * DAY);
    await fs.utimes(file, old, old); // still an old session: the retention clock is unchanged
    const svc = service();
    bind(svc);

    const first = await svc.runCleanup(prefsPath);
    expect(first.skippedUnarchived).toContain(file);
    await expect(fs.stat(file)).resolves.toBeDefined();

    // the next snapshot re-links it; now the guard allows the deletion
    await fs.rm(dest);
    await archiveCopy(file);
    const second = await svc.runCleanup(prefsPath);
    expect(second.deleted).toContain(file);
  });

  it('allows every deletion when no archive root is configured (today\'s behaviour)', async () => {
    const file = await oldPiSession();
    const svc = service({ requireArchiveRoot: null });
    bind(svc);

    const result = await svc.runCleanup(prefsPath);

    expect(result.deleted).toContain(file);
    expect(result.skippedUnarchived).toEqual([]);
    await expect(fs.stat(file)).rejects.toThrow();
  });

  it('picks the archive root up from SESSION_DELETE_REQUIRE_ARCHIVE_ROOT', async () => {
    const file = await oldPiSession();
    process.env.SESSION_DELETE_REQUIRE_ARCHIVE_ROOT = archiveRoot;
    const svc = new SessionCleanupService({
      archiveRetentionMs: 90 * DAY,
      autoArchiveMs: 0,
      dryRun: false,
      retentionMinDwellMs: 7 * DAY,
      piSessionDir: path.join(tmpDir, 'pi-sessions'),
      claudeSessionDir: path.join(tmpDir, 'claude-sessions'),
      antigravitySessionDir: path.join(tmpDir, 'antigravity-sessions'),
      devinSessionDir: path.join(tmpDir, 'devin-sessions'),
      deleteRequireArchiveHome: tmpDir,
    });
    bind(svc);

    const result = await svc.runCleanup(prefsPath);

    expect(result.skippedUnarchived).toContain(file);
    await expect(fs.stat(file)).resolves.toBeDefined();
  });

  it('with the guard off, still reports every deletion in a dry run', async () => {
    const file = await oldPiSession();
    const svc = service({ dryRun: true, requireArchiveRoot: null });
    bind(svc);

    const result = await svc.runCleanup(prefsPath);

    expect(result.wouldDelete).toContain(file);
    expect(result.skippedUnarchived).toEqual([]);
    expect(result.deleted).toEqual([]);
    await expect(fs.stat(file)).resolves.toBeDefined();
  });

  it('with the guard on, a dry run reports what it would keep instead of over-stating the deletion', async () => {
    const archived = await oldPiSession('2026-06-01T00-00-00-000Z_arch.jsonl');
    const unarchived = await oldPiSession('2026-06-02T00-00-00-000Z_unarch.jsonl');
    await archiveCopy(archived);
    // both are archived in prefs; the fixture above overwrote the prefs each time, so restore both
    await writeV1Prefs({ archivedSessionPaths: [archived, unarchived], pinnedSessionPaths: [] });
    const svc = service({ dryRun: true });
    bind(svc);

    const result = await svc.runCleanup(prefsPath);

    expect(result.wouldDelete).toContain(archived);
    expect(result.wouldDelete).not.toContain(unarchived);
    expect(result.skippedUnarchived).toEqual([unarchived]);
    expect(result.deleted).toEqual([]);
    await expect(fs.stat(archived)).resolves.toBeDefined();
    await expect(fs.stat(unarchived)).resolves.toBeDefined();
  });

  it('names the archive root at construction when the guard is on, and warns when the env value is empty', async () => {
    const records: any[] = [];
    setLogTap((r) => records.push(r));
    try {
      service();
      const on = records.find((r) => String(r.msg).includes('guard ON'));
      expect(on).toBeDefined();
      expect(String(on.msg)).toContain(archiveRoot);

      records.length = 0;
      process.env.SESSION_DELETE_REQUIRE_ARCHIVE_ROOT = '';
      new SessionCleanupService({ piSessionDir: path.join(tmpDir, 'pi-sessions') });
      const off = records.find((r) => String(r.msg).includes('set but empty'));
      expect(off).toBeDefined();
      expect(off.level).toBe('warn');
    } finally {
      setLogTap(null);
    }
  });

  it('re-checks the archive immediately before deleting (a file rewritten in the gap is kept)', async () => {
    const file = await oldPiSession();
    await archiveCopy(file);
    const svc = service();
    bind(svc);
    // First isArchived call is the pass-level check (passes); every later call answers "not archived",
    // i.e. the file was rewritten between the check and the unlink.
    const spy = vi.spyOn(svc as any, 'isArchived');
    const real = spy.getMockImplementation();
    let calls = 0;
    spy.mockImplementation(async (p: string) => (++calls <= 1 ? true : false));

    const result = await svc.runCleanup(prefsPath);

    expect(result.deleted).not.toContain(file);
    expect(result.skippedUnarchived).toContain(file);
    await expect(fs.stat(file)).resolves.toBeDefined();
    spy.mockRestore();
    void real;
  });

  it('refuses a candidate it cannot stat for any reason other than ENOENT', async () => {
    const dir = path.join(tmpDir, 'pi-sessions', '--root--');
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, '2026-06-01T00-00-00-000Z_loop.jsonl');
    await fs.symlink(file, file); // a self-referential link: stat fails with ELOOP, not ENOENT
    const old = new Date(Date.now() - 95 * DAY);
    await fs.lutimes(file, old, old);
    await writeV1Prefs({ archivedSessionPaths: [file], pinnedSessionPaths: [] });
    const svc = service();
    bind(svc);

    const result = await svc.runCleanup(prefsPath);

    expect(result.deleted).not.toContain(file);
    expect(result.skippedUnarchived).toContain(file);
    await expect(fs.lstat(file)).resolves.toBeDefined();
  });

  it('hardlinks into the session archive before cleanup deletes an unguarded file', async () => {
    const file = await oldPiSession();
    const root = path.join(tmpDir, 'session-archive-unguarded');
    const mirror = path.join(root, 'mirror');
    await fs.mkdir(mirror, { recursive: true });
    const originalHome = process.env.HOME;
    process.env.HOME = tmpDir;
    process.env.SESSION_ARCHIVE_ROOT = root;
    process.env.SESSION_DELETE_REQUIRE_ARCHIVE_ROOT = '';
    try {
      const svc = new SessionCleanupService({
        archiveRetentionMs: 90 * DAY,
        autoArchiveMs: 0,
        dryRun: false,
        retentionMinDwellMs: 7 * DAY,
        piSessionDir: path.join(tmpDir, 'pi-sessions'),
        claudeSessionDir: path.join(tmpDir, 'claude-sessions'),
        antigravitySessionDir: path.join(tmpDir, 'antigravity-sessions'),
        devinSessionDir: path.join(tmpDir, 'devin-sessions'),
      });
      bind(svc);

      const result = await svc.runCleanup(prefsPath);

      expect(result.deleted).toContain(file);
      await expect(fs.stat(file)).rejects.toThrow();
      expect(await fs.stat(path.join(mirror, path.relative(tmpDir, file)))).toBeDefined();
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
    }
  });

  it('reads the cleanup guard mirror from SESSION_ARCHIVE_ROOT plus /mirror', async () => {
    const file = await oldPiSession();
    const root = path.join(tmpDir, 'session-archive');
    const mirror = path.join(root, 'mirror');
    const dest = path.join(mirror, path.relative(tmpDir, file));
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.link(file, dest);
    const unarchived = path.join(tmpDir, 'pi-sessions', '--root--', '2026-06-01T00-00-00-000Z_unarchived.jsonl');
    await fs.writeFile(unarchived, '{"type":"session","id":"unarchived"}\n', 'utf-8');
    const old = new Date(Date.now() - 95 * DAY);
    await fs.utimes(unarchived, old, old);
    await writeV1Prefs({ archivedSessionPaths: [file, unarchived], pinnedSessionPaths: [] });
    process.env.SESSION_ARCHIVE_ROOT = root;
    const svc = new SessionCleanupService({
      archiveRetentionMs: 90 * DAY,
      autoArchiveMs: 0,
      dryRun: false,
      retentionMinDwellMs: 7 * DAY,
      piSessionDir: path.join(tmpDir, 'pi-sessions'),
      claudeSessionDir: path.join(tmpDir, 'claude-sessions'),
      antigravitySessionDir: path.join(tmpDir, 'antigravity-sessions'),
      devinSessionDir: path.join(tmpDir, 'devin-sessions'),
      deleteRequireArchiveHome: tmpDir,
    });
    bind(svc);

    const result = await svc.runCleanup(prefsPath);

    expect(result.deleted).toContain(file);
    expect(result.deleted).not.toContain(unarchived);
    expect(result.skippedUnarchived).toContain(unarchived);
    await expect(fs.stat(file)).rejects.toThrow();
    await expect(fs.stat(unarchived)).resolves.toBeDefined();
    await expect(fs.stat(dest)).resolves.toBeDefined();
  });
});
