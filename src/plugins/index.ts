import boardPlugin from './board.ts';
import gitPlugin from './git.ts';
import limitsPlugin from './limits.ts';
import schedulePlugin from './schedule.ts';

export { none, password, token } from './auths.ts';
export { defaults } from './defaults.ts';
export { default as eyes } from './eyes.ts';
export { github } from './github.ts';
export { box, local } from './runners.ts';

export const board = () => boardPlugin;
export const git = () => gitPlugin;
export const limits = () => limitsPlugin;
export const schedule = () => schedulePlugin;
