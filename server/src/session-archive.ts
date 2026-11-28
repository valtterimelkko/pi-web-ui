import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createLogger } from './logging/logger.js';

const logger = createLogger('SessionArchive');

export const DEFAULT_SESSION_ARCHIVE_ROOT = '/srv/session-archive';

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** Root of the host's session archive. The mirror lives below it. */
export function resolveSessionArchiveRoot(env: NodeJS.ProcessEnv = process.env): string {
  return nonEmpty(env.SESSION_ARCHIVE_ROOT) ?? DEFAULT_SESSION_ARCHIVE_ROOT;
}

/** Mirror used by archive-before-delete. The deprecated cleanup guard variable is deliberately not read here. */
export function resolveSessionArchiveMirrorRoot(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveSessionArchiveRoot(env), 'mirror');
}

/**
 * Mirror root for SessionCleanup's delete guard. The guard remains opt-in: the new
 * SESSION_ARCHIVE_ROOT contract names the parent root, while the deprecated
 * SESSION_DELETE_REQUIRE_ARCHIVE_ROOT is an exact mirror-path override (including the
 * historical blank-means-off behaviour).
 */
export function resolveSessionCleanupArchiveMirrorRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.SESSION_DELETE_REQUIRE_ARCHIVE_ROOT !== undefined) {
    return nonEmpty(env.SESSION_DELETE_REQUIRE_ARCHIVE_ROOT);
  }
  const root = nonEmpty(env.SESSION_ARCHIVE_ROOT);
  return root ? path.join(root, 'mirror') : undefined;
}

export interface ArchiveBeforeDeleteOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Return true for files that must not be preserved (for example copied credentials). */
  excludeFile?: (file: string, relativeToTarget: string) => boolean;
}

function utcStamp(date: Date): string {
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}${pad(date.getUTCMilliseconds(), 3)}Z`;
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await fs.lstat(file);
    return true;
  } catch {
    return false;
  }
}

async function nextPreviousPath(dest: string): Promise<string> {
  const base = `${dest}.prev-${utcStamp(new Date())}`;
  if (!(await pathExists(base))) return base;
  for (let index = 2; index < 100; index += 1) {
    const candidate = `${base}.${index}`;
    if (!(await pathExists(candidate))) return candidate;
  }
  return `${base}.${process.pid}`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function warn(message: string): void {
  logger.warn(`[SessionArchive] ${message}`);
}

async function mirrorRootIsDirectory(mirrorRoot: string): Promise<boolean> {
  try {
    return (await fs.stat(mirrorRoot)).isDirectory();
  } catch {
    return false;
  }
}

async function archiveOneFile(file: string, mirrorRoot: string, homeDir: string): Promise<boolean> {
  const absolute = path.resolve(file);
  const relative = path.relative(homeDir, absolute);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    warn(`cannot mirror ${absolute}: it is outside the archived home ${homeDir}; deletion continues`);
    return false;
  }

  if (!(await mirrorRootIsDirectory(mirrorRoot))) {
    warn(`archive root is missing or not a directory: ${mirrorRoot}; ${absolute} will be deleted without an archive hardlink`);
    return false;
  }

  const dest = path.join(mirrorRoot, relative);
  try {
    const source = await fs.stat(absolute);
    if (!source.isFile()) {
      warn(`cannot mirror ${absolute}: not a regular file; deletion continues`);
      return false;
    }
    await fs.mkdir(path.dirname(dest), { recursive: true });

    let existing: Awaited<ReturnType<typeof fs.stat>> | undefined;
    try {
      existing = await fs.stat(dest);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    if (existing) {
      if (existing.ino === source.ino && existing.dev === source.dev) return true;
      const previous = await nextPreviousPath(dest);
      await fs.link(dest, previous);
      await fs.unlink(dest);
      logger.info(`[SessionArchive] preserved existing archived file as ${previous}`);
    }

    await fs.link(absolute, dest);
    return true;
  } catch (err) {
    warn(`archive-before-delete failed for ${absolute}: ${errorMessage(err)}; deletion continues`);
    return false;
  }
}

async function walkRegularFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walkRegularFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/**
 * Best-effort hardlink archival immediately before a session runtime path is deleted.
 * This function never throws: deletion remains fail-open by contract. It only writes
 * below an already-existing mirror root; a missing root is a warning, not a reason to
 * create a new archive in the wrong place.
 */
export async function archiveSessionPathBeforeDelete(
  target: string,
  options: ArchiveBeforeDeleteOptions = {},
): Promise<boolean> {
  const env = options.env ?? process.env;
  const homeDir = path.resolve(options.homeDir ?? nonEmpty(env.HOME) ?? os.homedir());
  const mirrorRoot = resolveSessionArchiveMirrorRoot(env);
  let stat;
  try {
    stat = await fs.lstat(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true;
    warn(`cannot inspect ${path.resolve(target)} before deletion: ${errorMessage(err)}; deletion continues`);
    return false;
  }

  if (stat.isDirectory()) {
    try {
      const files = (await walkRegularFiles(target))
        .filter((file) => !options.excludeFile?.(file, path.relative(target, file)));
      let archived = true;
      for (const file of files) {
        archived = (await archiveOneFile(file, mirrorRoot, homeDir)) && archived;
      }
      return archived;
    } catch (err) {
      warn(`cannot enumerate ${path.resolve(target)} before deletion: ${errorMessage(err)}; deletion continues`);
      return false;
    }
  }

  if (stat.isFile()) return archiveOneFile(target, mirrorRoot, homeDir);

  // Deleting a symlink or socket-like entry does not delete the linked session data.
  return true;
}

/** Credential-bearing file names that are never hardlinked into the session archive (which is backed up off-host).
 *  Matches the exact names and their temp/rename copies (e.g. `auth.json.<pid>.<rand>.tmp`), case-insensitively. */
const CREDENTIAL_BASENAMES = ['auth.json', 'models.json', 'credentials.json'];
export function isCredentialFile(file: string): boolean {
  const base = path.basename(file).toLowerCase();
  return CREDENTIAL_BASENAMES.some((name) => base === name || base.startsWith(`${name}.`));
}
