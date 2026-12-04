import { definePlugin, ReadInstances } from '@jannik-stacks/agi/plugins';

const event = { id: 'listed', issue: 1, kind: 'label' as const, label: 'go', actor: 'lister', bot: true, trusted: true, at: '' };

export default definePlugin({
  name: 'lister',
  needs: { instances: ReadInstances },
  hooks: {
    async *events(_, { needs, signal }) {
      const instances = await needs.instances();
      yield { instance: instances.map(({ name }) => name).join(','), event };
      await new Promise(resolve => signal.addEventListener('abort', resolve));
    },
  },
});
