import { makeHandler, makePlugin, RunCommand } from '@jannik-stacks/agi/plugins';

export default makePlugin({
  name: 'dry-run',
  handles: makeHandler(RunCommand, async function* ({ argv }) {
    yield { type: 'line' as const, text: `would run: ${argv.join(' ')}` };
    yield { type: 'exit' as const, code: 0, used: { peak: 0, cpu: 0 } };
  }),
});
