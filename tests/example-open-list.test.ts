import { spawnSync } from 'node:child_process';
import { cpSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureInstance } from '../src/instance.ts';
import { writeIssueFile } from '../examples/plugins/trackers/folder.ts';
import { makeTrackerWorld as world, writeClosed } from './tracker-cli-fixtures.ts';

const examples = join(import.meta.dirname, '../examples');

describe('the open-list example', () => {
  it('prints the open issues of the instance tracker through the real CLI', async () => {
    const w = world();
    const data = join(w.root, 'data');
    const i = await ensureInstance(data, 'seed', w.seed);
    cpSync(join(examples, 'starter'), join(w.seed, '.agentgraph'), { recursive: true });
    await writeIssueFile(i.tracker, { title: 'Fix a bug', author: 'morgan', labels: [] }, '');
    await writeIssueFile(i.tracker, { title: 'Old news', author: 'morgan', labels: [] }, '');
    await writeIssueFile(i.tracker, { title: 'Add a feature', author: 'morgan', labels: [] }, '');
    await writeClosed(i.tracker, 'morgan', 2);
    const config = join(w.root, 'agentgraph.config.ts');
    writeFileSync(
      config,
      `import base from ${JSON.stringify(join(examples, 'plugins/trackers/agentgraph.config.ts'))};
import openList from ${JSON.stringify(join(examples, 'plugins/open-list.ts'))};
export default { ...base, plugins: [...base.plugins, openList] };`
    );
    const ran = spawnSync(process.execPath, [join(import.meta.dirname, '../bin/run.ts'), 'open-list', '--data', data], {
      cwd: w.seed,
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_OPTIONS: '',
        AGENTGRAPH_CONFIG: config,
        AGENTGRAPH_TRACKER_DIR: '',
        AGENTGRAPH_DIR: '',
      },
    });
    expect([ran.status, ran.stderr, ran.stdout]).toEqual([0, '', '#1 Fix a bug\n#3 Add a feature\n']);
  });
});
