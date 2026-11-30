import { getSha } from './hash.ts';
import { readOrUndefined, readSyncOrUndefined } from './read.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { link, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, hostname, uptime } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

export const readStateDir = () => process.env.AGENTGRAPH_STATE || join(homedir(), '.cache', 'agentgraph');
const heartbeats = () => join(readStateDir(), 'owners');

export const ownerId = randomBytes(6).toString('hex');
let beating: NodeJS.Timeout | undefined;

const beat = () => {
  mkdirSync(heartbeats(), { recursive: true });
  writeFileSync(join(heartbeats(), ownerId), '');
};

export const startHeartbeat = () => {
  beat();
  if (!beating) (beating = setInterval(beat, 30_000)).unref();
  return `${process.pid}:${ownerId}:${hostname()}`;
};

const isPidRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

const bootedAt = () => Date.now() - uptime() * 1000;

export const isOwnerRunning = (label: string, writtenAt = Date.now()) => {
  if (!label) throw new Error('owner record is empty');
  const [pid, owner, host] = label.split(':');
  if (owner === ownerId) return true;
  const running = writtenAt > bootedAt() - 60_000 && Number(pid) > 0 && isPidRunning(Number(pid));
  if (host === hostname()) return running;
  const beat = owner ? readSyncOrUndefined(() => statSync(join(heartbeats(), owner)).mtimeMs) : undefined;
  return (beat !== undefined && Date.now() - beat < 120_000) || running;
};

export const isLockedByOtherProcess = (path: string) =>
  readSyncOrUndefined(() => {
    const pid = readFileSync(`${path}.lock`, 'utf8').trim();
    return Number(pid) !== process.pid && isOwnerRunning(pid, statSync(`${path}.lock`).mtimeMs);
  }) ?? false;

const release = (path: string, holder: string) => async () => {
  if ((await readFile(path, 'utf8').catch(readOrUndefined)) === holder) await rm(path, { force: true });
};
const exists = (e: unknown) => (e as NodeJS.ErrnoException).code === 'EEXIST';

export class LockHeldError extends Error {
  constructor(holder: string) {
    super(`held by ${holder || 'an initializing owner'}`);
  }
}

const succeed = async (path: string, before: string, candidate: string) => {
  let claim = `${path}.${getSha(before)}.next`;
  for (;;) {
    try {
      await link(candidate, claim);
      break;
    } catch (e) {
      if (!exists(e)) throw e;
      const other = await readFile(claim, 'utf8').catch(readOrUndefined);
      if (other === undefined || isOwnerRunning(other)) return false;
      claim = `${path}.${getSha(`${claim}\0${other}`)}.next`;
    }
  }
  try {
    if ((await readFile(path, 'utf8').catch(readOrUndefined)) !== before) return false;
    await rename(candidate, path);
    return true;
  } finally {
    await rm(claim, { force: true });
  }
};
export const createLock = async (path: string) => {
  const holder = `${startHeartbeat()}:${randomUUID()}`;
  const candidate = `${path}.${randomUUID()}`;
  await writeFile(candidate, holder, { flag: 'wx' });
  try {
    for (let tries = 0; tries < 2; tries++) {
      try {
        await link(candidate, path);
        return release(path, holder);
      } catch (e) {
        if (!exists(e)) throw e;
        const before = await readFile(path, 'utf8').catch(readOrUndefined);
        const written = (await stat(path).catch(readOrUndefined))?.mtimeMs;
        if (before === undefined || written === undefined) continue;
        if (before ? isOwnerRunning(before, written) : Date.now() - written < 120_000) throw new LockHeldError(before);
        if (await succeed(path, before, candidate)) return release(path, holder);
        break;
      }
    }
    throw new LockHeldError('');
  } finally {
    await rm(candidate, { force: true });
  }
};

export const waitForLock = async (name: string, dir = join(readStateDir(), 'locks')) => {
  const path = join(dir, `${name}.lock`);
  await mkdir(dirname(path), { recursive: true });
  for (;;) {
    const taken = await createLock(path).catch(e => (e instanceof LockHeldError ? undefined : Promise.reject(e)));
    if (taken) return taken;
    await setTimeout(500);
  }
};

/** @internal */
export const findLoopLock = (checkout: string) => join(readStateDir(), 'loops', `${getSha(checkout, 16)}.lock`);

const readTextSync = (path: string) => readSyncOrUndefined(() => readFileSync(path, 'utf8'));

export const readLoopHolder = (checkout: string) => {
  const path = findLoopLock(checkout);
  const holder = readTextSync(path);
  const written = readSyncOrUndefined(() => statSync(path).mtimeMs);
  if (!holder || !isOwnerRunning(holder, written)) return undefined;
  const [pid, , host = ''] = holder.split(':');
  return { pid: Number(pid), host, stopping: readTextSync(`${path}.stopping`) === holder };
};

export const createLoopLock = async (checkout: string, onWait = (_pid: number) => {}, signal?: AbortSignal) => {
  const path = findLoopLock(checkout);
  const marker = `${path}.stopping`;
  await mkdir(dirname(path), { recursive: true });
  let warned = false;
  for (;;) {
    const release = await createLock(path).catch((e: unknown) => {
      if (!(e instanceof LockHeldError)) throw e;
      const holder = readLoopHolder(checkout);
      if (holder && !holder.stopping) throw e;
      if (holder && !warned) {
        warned = true;
        onWait(holder.pid);
      }
    });
    if (release) {
      const holder = await readFile(path, 'utf8');
      return {
        stop: async () => {
          const next = `${marker}.${randomUUID()}`;
          await writeFile(next, holder);
          await rename(next, marker);
        },
        release: async () => {
          await release();
          if ((await readFile(marker, 'utf8').catch(readOrUndefined)) === holder) await rm(marker, { force: true });
        },
      };
    }
    await setTimeout(500, undefined, { signal });
  }
};
