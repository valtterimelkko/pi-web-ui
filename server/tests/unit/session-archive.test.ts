import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import {
  archiveSessionPathBeforeDelete,
  resolveSessionArchiveMirrorRoot,
  resolveSessionArchiveRoot,
  resolveSessionCleanupArchiveMirrorRoot,
} from '../../src/session-archive.js';
import { setLogTap } from '../../src/logging/logger.js';

describe('session archive before delete', () => {
  let scratch: string;
  let home: string;
  let archiveRoot: string;
  let mirrorRoot: string;

  beforeEach(async () => {
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'recovery-pwuarch-session-archive-'));
    home = path.join(scratch, 'home');
    archiveRoot = path.join(scratch, 'archive');
    mirrorRoot = path.join(archiveRoot, 'mirror');
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(mirrorRoot, { recursive: true });
  });

  afterEach(async () => {
    setLogTap(null);
    await fs.rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }).catch(() => {});
  });

  async function liveFile(rel = '.pi/agent/sessions/--cwd--/session.jsonl', contents = '{"type":"session"}\n'): Promise<string> {
    const file = path.join(home, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, contents, 'utf-8');
    return file;
  }

  it('resolves the archive root and mirror root with the /srv default', () => {
    expect(resolveSessionArchiveRoot({})).toBe('/srv/session-archive');
    expect(resolveSessionArchiveMirrorRoot({})).toBe('/srv/session-archive/mirror');
    expect(resolveSessionArchiveMirrorRoot({ SESSION_ARCHIVE_ROOT: '/tmp/archive' })).toBe('/tmp/archive/mirror');
  });

  it('resolves the cleanup mirror from SESSION_ARCHIVE_ROOT and keeps the deprecated exact-path override', () => {
    expect(resolveSessionCleanupArchiveMirrorRoot({})).toBeUndefined();
    expect(resolveSessionCleanupArchiveMirrorRoot({ SESSION_ARCHIVE_ROOT: '/tmp/archive' })).toBe('/tmp/archive/mirror');
    expect(resolveSessionCleanupArchiveMirrorRoot({
      SESSION_ARCHIVE_ROOT: '/tmp/archive',
      SESSION_DELETE_REQUIRE_ARCHIVE_ROOT: '/tmp/legacy-mirror',
    })).toBe('/tmp/legacy-mirror');
    expect(resolveSessionCleanupArchiveMirrorRoot({ SESSION_DELETE_REQUIRE_ARCHIVE_ROOT: '' })).toBeUndefined();
  });

  it('hardlinks a session file into mirror/<home-relative path>', async () => {
    const file = await liveFile();

    const archived = await archiveSessionPathBeforeDelete(file, { homeDir: home, env: { SESSION_ARCHIVE_ROOT: archiveRoot } });

    expect(archived).toBe(true);
    const dest = path.join(mirrorRoot, path.relative(home, file));
    const [live, copy] = await Promise.all([fs.stat(file), fs.stat(dest)]);
    expect(copy.ino).toBe(live.ino);
    expect(copy.dev).toBe(live.dev);
  });

  it('preserves a different existing archived file as <name>.prev-<UTC stamp> before linking the new one', async () => {
    const file = await liveFile('.claude/projects/-root-x/session.jsonl', 'new-live\n');
    const dest = path.join(mirrorRoot, path.relative(home, file));
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, 'older-archived\n', 'utf-8');

    const archived = await archiveSessionPathBeforeDelete(file, { homeDir: home, env: { SESSION_ARCHIVE_ROOT: archiveRoot } });

    expect(archived).toBe(true);
    expect(await fs.readFile(dest, 'utf-8')).toBe('new-live\n');
    const siblings = await fs.readdir(path.dirname(dest));
    const prev = siblings.find((name) => name.startsWith('session.jsonl.prev-'));
    expect(prev).toMatch(/^session\.jsonl\.prev-\d{8}T\d{9}Z/);
    expect(await fs.readFile(path.join(path.dirname(dest), prev!), 'utf-8')).toBe('older-archived\n');
  });

  it('does not duplicate or rename an archive entry that is already the same hardlink', async () => {
    const file = await liveFile();
    const dest = path.join(mirrorRoot, path.relative(home, file));
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.link(file, dest);

    const archived = await archiveSessionPathBeforeDelete(file, { homeDir: home, env: { SESSION_ARCHIVE_ROOT: archiveRoot } });

    expect(archived).toBe(true);
    const names = await fs.readdir(path.dirname(dest));
    expect(names).toEqual([path.basename(dest)]);
  });

  it('archives every regular file below a session directory at its home-relative path', async () => {
    const dir = path.join(home, '.pi/agent/sessions/--cwd--/2026-11-28T00-00-00-000Z_child');
    await fs.mkdir(path.join(dir, 'nested'), { recursive: true });
    await fs.writeFile(path.join(dir, 'transcript.jsonl'), 'turn\n', 'utf-8');
    await fs.writeFile(path.join(dir, 'nested', 'sidecar.json'), '{}\n', 'utf-8');

    const archived = await archiveSessionPathBeforeDelete(dir, { homeDir: home, env: { SESSION_ARCHIVE_ROOT: archiveRoot } });

    expect(archived).toBe(true);
    for (const rel of ['transcript.jsonl', 'nested/sidecar.json']) {
      const copy = path.join(mirrorRoot, path.relative(home, path.join(dir, rel)));
      const original = path.join(dir, rel);
      const [live, archivedCopy] = await Promise.all([fs.stat(original), fs.stat(copy)]);
      expect(archivedCopy.ino).toBe(live.ino);
    }
  });

  it('fails open with a warning when the mirror root is missing and does not create it', async () => {
    const missingArchiveRoot = path.join(scratch, 'missing-archive');
    const file = await liveFile();
    const records: Array<{ level: string; msg: string; component: string }> = [];
    setLogTap((record) => records.push(record));

    const archived = await archiveSessionPathBeforeDelete(file, { homeDir: home, env: { SESSION_ARCHIVE_ROOT: missingArchiveRoot } });

    expect(archived).toBe(false);
    await expect(fs.stat(path.join(missingArchiveRoot, 'mirror'))).rejects.toThrow();
    const warning = records.find((record) => record.level === 'warn' && record.component === 'SessionArchive');
    expect(warning).toBeDefined();
    expect(String(warning?.msg)).toContain('archive root is missing');
  });

  it('refuses paths outside the mirrored home without touching the archive', async () => {
    const outside = path.join(scratch, 'outside.jsonl');
    await fs.writeFile(outside, 'outside\n', 'utf-8');

    const archived = await archiveSessionPathBeforeDelete(outside, { homeDir: home, env: { SESSION_ARCHIVE_ROOT: archiveRoot } });

    expect(archived).toBe(false);
    await expect(fs.stat(path.join(mirrorRoot, 'outside.jsonl'))).rejects.toThrow();
  });
});

describe('isCredentialFile (review finding 1: temp credential copies are never archived)', () => {
  it('matches the credential names and their temp/rename copies, case-insensitively', async () => {
    const { isCredentialFile } = await import('../../src/session-archive.js');
    for (const name of ['auth.json', 'AUTH.JSON', 'models.json', 'credentials.json', 'auth.json.1234.ab12cd.tmp', 'models.json.tmp', '/x/home/.commandcode/auth.json.9.z.tmp']) {
      expect(isCredentialFile(name)).toBe(true);
    }
  });
  it('does not match transcripts or ordinary config', async () => {
    const { isCredentialFile } = await import('../../src/session-archive.js');
    for (const name of ['session.jsonl', 'settings.json', 'journal.jsonl', 'author.json', 'my-auth.json', 'AGENTS.md']) {
      expect(isCredentialFile(name)).toBe(false);
    }
  });
});
