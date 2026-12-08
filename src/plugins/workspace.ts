import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { definePlugin } from '../define.ts';
import { OpenWorkspace, CloseWorkspace } from '../requests.ts';
import { getSha } from '../hash.ts';
import { createLock, isOwnerRunning } from '../owner.ts';
import { makeInfraError } from '../exec.ts';

const opened = new Map<string, { caller: string; owner: string; lease: string; release: () => Promise<void> }>();

export default definePlugin({
  name: 'workspace',
  handles: [OpenWorkspace, CloseWorkspace],
  hooks: {
    'workspace.open': async ({ run, restore, owner }, { files, caller, signal }) => {
      if (restore !== undefined && run === undefined) throw makeInfraError('restoring a workspace requires a run');
      const root = join(resolve(files.dir), 'workspaces', run === undefined ? randomUUID() : getSha(run));
      const dir = join(root, 'files');
      const input = join(root, 'input');
      if (restore !== undefined && (restore !== dir || !existsSync(dir)))
        throw makeInfraError('the saved workspace is unavailable to this opener');
      try {
        const previous = opened.get(dir);
        if (previous && !isOwnerRunning(previous.owner)) {
          await previous.release();
          opened.delete(dir);
        }
        await mkdir(root, { recursive: true });
        const release = await createLock(join(root, 'lease.lock'));
        try {
          await Promise.all([dir, input].map(path => mkdir(path, { recursive: true })));
          signal.throwIfAborted();
          const lease = randomUUID();
          opened.set(dir, { caller, owner, lease, release });
          return { dir, input, lease };
        } catch (error) {
          await release();
          throw error;
        }
      } catch (error) {
        throw makeInfraError(`workspace open: ${String(error)}`);
      }
    },
    'workspace.close': async ({ work, lease }, { caller }) => {
      const found = opened.get(work);
      if (!found || found.caller !== caller || found.lease !== lease)
        throw makeInfraError('this caller does not hold the workspace');
      await found.release();
      opened.delete(work);
    },
  },
});
