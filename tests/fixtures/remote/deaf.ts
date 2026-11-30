import { definePlugin } from '@jannik-stacks/agi/plugins';

process.exit = (() => {}) as typeof process.exit;
setInterval(() => {}, 1000);

export default definePlugin({ name: 'deaf' });
