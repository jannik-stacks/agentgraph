import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { definePlugin, engine } from '@jannik-stacks/agi/plugins';

export default definePlugin({
  name: 'commander',
  hooks: {
    'instances.changed': async ({ instances }, { call, files }) => {
      if (instances.length === 0) return;
      const started = await call(engine.startRun, { instance: 'a', workflow: 'issue', subject: '7', text: 'Say hi.' });
      const read = await call(engine.readRun, { id: started.id });
      const listed = await call(engine.listRuns, { subject: { plugin: 'folder', id: '7' }, live: true });
      const told = await call(engine.tellRun, { id: started.id, text: 'Use a short greeting.' });
      await call(engine.stopRun, { id: started.id, why: 'enough' });
      const missing = await call(engine.readRun, { id: 'nope' }).catch((error: Error) => error.message);
      const result = { started, read: read.run.id, listed: listed.map(r => r.id), told: told.id, missing };
      await mkdir(files.dir, { recursive: true });
      await writeFile(join(files.dir, 'result.json'), JSON.stringify(result));
    },
  },
});
