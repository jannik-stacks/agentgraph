import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { definePlugin, engineRequests } from '@jannik-stacks/agi/plugins';

export default definePlugin({
  name: 'commander',
  needs: engineRequests,
  hooks: {
    async *events(_, { needs, files }) {
      const started = await needs.startRun({ instance: 'a', workflow: 'issue', subject: '7', text: 'Say hi.' });
      const read = await needs.readRun({ id: started.id });
      const listed = await needs.listRuns({ subject: '7', live: true });
      const told = await needs.tellRun({ id: started.id, text: 'Use a short greeting.' });
      await needs.stopRun({ id: started.id, why: 'enough' });
      const missing = await needs.readRun({ id: 'nope' }).catch((error: Error) => error.message);
      const result = { started, read: read.run.id, listed: listed.map(r => r.id), told: told.id, missing };
      await mkdir(files.dir, { recursive: true });
      await writeFile(join(files.dir, 'result.json'), JSON.stringify(result));
      yield* [];
    },
  },
});
