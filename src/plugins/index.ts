import boardPlugin from './board.ts';
import budgetsPlugin from './budgets.ts';
import gitPlugin from './git.ts';
import limitsPlugin from './limits.ts';
import schedulePlugin from './schedule.ts';

export { none, password, token } from './auths.ts';
export { defaults } from './defaults.ts';
export { github } from './github.ts';
export { box, local } from './runners.ts';

export const board = () => boardPlugin;
export const budgets = () => budgetsPlugin;
export const git = () => gitPlugin;
export const limits = () => limitsPlugin;
export const schedule = () => schedulePlugin;
