/**
 * Media folders. The list is kept in the frame-shift hob (Settings, Media folders). Every few minutes this asks for it,
 * counts the videos in each folder and reports the numbers back. Nothing is moved, changed, converted or deleted.
 */

import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { logger } from '../src/lib/sentry';
import { VIDEO } from './disc-contents';
import { readSettings } from './hobwork-service';

const EVERY_MS = 5 * 60_000;
const TIMEOUT_MS = 8000;
const DEPTH = 8;
const MOST = 50_000;

export interface Folder {
  id: number;
  path: string;
}
export interface Seen extends Folder {
  found: number | null;
  error: string | null;
}

/** The videos in `dir` and the folders inside it. Hidden entries and links to elsewhere are left out. */
async function count(dir: string, depth: number): Promise<number> {
  let found = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isFile() && VIDEO.test(entry.name)) found++;
    else if (entry.isDirectory() && depth < DEPTH) {
      // One folder that cannot be read does not hide the rest.
      found += await count(path.join(dir, entry.name), depth + 1).catch(
        () => 0,
      );
    }
    if (found >= MOST) return MOST;
  }
  return found;
}

export async function look(base: string, folder: Folder): Promise<Seen> {
  const full = path.resolve(base, folder.path);
  const inside = path.relative(path.resolve(base), full);
  if (inside.startsWith('..') || path.isAbsolute(inside)) {
    return { ...folder, found: null, error: 'Not on the shared drive' };
  }
  try {
    return { ...folder, found: await count(full, 0), error: null };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      ...folder,
      found: null,
      error:
        code === 'ENOENT' || code === 'ENOTDIR' ? 'Not found' : 'Cannot open',
    };
  }
}

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

/** One round: ask for the folders, look in them, report. Does nothing when Hobwork is not connected. */
export async function checkFolders(
  base: string,
  send: Fetcher = (input, init) => fetch(input, init),
): Promise<void> {
  const { url } = readSettings();
  if (!url) return;
  const post = async (seen?: Seen[]) => {
    const response = await send(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'folders', ...(seen ? { seen } : {}) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Hobwork answered ${response.status}`);
    const body = (await response.json()) as { folders?: unknown };
    return (Array.isArray(body.folders) ? body.folders : []).filter(
      (f): f is Folder =>
        Number.isInteger(f?.id) && typeof f?.path === 'string',
    );
  };
  const folders = await post();
  if (folders.length === 0) return;
  const seen: Seen[] = [];
  for (const folder of folders) seen.push(await look(base, folder));
  await post(seen);
}

export function startFolderWatcher(): void {
  const base = process.env.FRAME_SHIFT_HOME || process.env.HOME || '/';
  let busy = false;
  const run = async () => {
    if (busy) return;
    busy = true;
    try {
      await checkFolders(base);
    } catch (error) {
      logger.warn('[MediaFolders] Could not check the folders', {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      busy = false;
    }
  };
  setTimeout(run, 10_000).unref();
  setInterval(run, EVERY_MS).unref();
}
