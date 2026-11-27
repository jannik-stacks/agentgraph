import type * as FileSystem from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';
import { fileStore, Store } from '../src/store.ts';
import { tmp } from './kit.ts';

const fs = createRequire(import.meta.url)('node:fs') as typeof FileSystem;

const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('removes the temporary upload when interrupted after fsync and before rename', async () => {
  const dir = tmp('interrupted-upload');
  directories.push(dir);
  const controller = new AbortController();
  const fsync = fs.fsyncSync;
  let synced = false;
  vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(fd => {
    fsync(fd);
    synced = true;
    controller.abort(new Error('interrupted publication'));
  });
  syncBuiltinESMExports();
  await expect(
    Effect.runPromise(
      Effect.flatMap(Store, store => store.putFile(new Uint8Array([1, 2, 3]), controller.signal)).pipe(
        Effect.provide(fileStore(dir)),
        Effect.mapError(error => error.cause)
      )
    )
  ).rejects.toThrow('interrupted publication');
  expect(synced).toBe(true);
  expect(readdirSync(join(dir, 'files'))).toEqual([]);
});

it('leaves no final upload when rename fails', async () => {
  const dir = tmp('failed-upload');
  directories.push(dir);
  vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
    throw new Error('publication failed');
  });
  syncBuiltinESMExports();
  await expect(
    Effect.runPromise(
      Effect.flatMap(Store, store => store.putFile(new Uint8Array([1, 2, 3]), new AbortController().signal)).pipe(
        Effect.provide(fileStore(dir)),
        Effect.mapError(error => error.cause)
      )
    )
  ).rejects.toThrow('publication failed');
  expect(readdirSync(join(dir, 'files'))).toEqual([]);
});
