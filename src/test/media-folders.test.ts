import { afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { initializeServerMonitoring } from '../lib/sentry';
import { resetDatabase } from '../../server/database';
import { saveSettings } from '../../server/hobwork-service';
import { checkFolders, look } from '../../server/media-folders';

const HOOK = 'https://hob.example/_hobwork/hooks/events/secret-token';
let base: string;

beforeAll(() => initializeServerMonitoring());
beforeEach(() => {
  resetDatabase();
  base = mkdtempSync(path.join(tmpdir(), 'folders-'));
  mkdirSync(path.join(base, 'Movies', 'Old'), { recursive: true });
  for (const name of ['a.mkv', 'Old/b.MP4', 'notes.txt', '.hidden.mkv']) {
    writeFileSync(path.join(base, 'Movies', name), 'x');
  }
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

test('videos are counted, also in folders inside; a missing or outside folder says so', async () => {
  expect(await look(base, { id: 1, path: 'Movies' })).toEqual({
    id: 1,
    path: 'Movies',
    found: 2,
    error: null,
  });
  expect((await look(base, { id: 2, path: 'Gone' })).error).toBe('Not found');
  expect((await look(base, { id: 3, path: '../..' })).error).toBe(
    'Not on the shared drive',
  );
});

test('the folders are asked for and the counts sent back; nothing happens when not connected', async () => {
  const sent: unknown[] = [];
  const hobwork = async (_: string, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ folders: [{ id: 7, path: 'Movies' }] });
  };
  await checkFolders(base, hobwork);
  expect(sent).toEqual([]);
  saveSettings({ url: HOOK });
  await checkFolders(base, hobwork);
  expect(sent).toEqual([
    { type: 'folders' },
    {
      type: 'folders',
      seen: [{ id: 7, path: 'Movies', found: 2, error: null }],
    },
  ]);
});
