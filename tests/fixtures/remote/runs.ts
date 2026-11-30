import { definePlugin, RunCommand } from '@jannik-stacks/agi/plugins';

export default definePlugin({ name: 'runs', needs: { run: RunCommand } });
