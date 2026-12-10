import { definePlugin } from '../../src/plugin.ts';
import workspace from '../../src/plugins/workspace.ts';
import { engine } from '../../src/requests.ts';
import { serving } from '../../src/run/served.ts';
import { makePlainRunner } from './plain-runner.ts';

const sender = definePlugin({
  name: 'sender',
  hooks: {
    'instances.changed': async ({ instances }, { call }) => {
      const id = process.env.AGENTGRAPH_TEST_INPUT_ID;
      const instance = instances[0]?.name;
      if (!id || !instance) return;
      serving.get(instance)!.poke = () => process.exit(23);
      await call(engine.inputRun, { instance, id, key: 'one', text: 'Keep reviewing.' });
      throw new Error('input returned before the scheduler wake');
    },
  },
});

export default { harnesses: [], plugins: [workspace, makePlainRunner(), sender] };
