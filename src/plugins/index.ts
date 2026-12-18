import boardPlugin from './board.ts';
import limitsPlugin from './limits.ts';
import schedulePlugin from './schedule.ts';

export { none, password, token } from './auths.ts';
export { comments } from './comments.ts';
export { defaults } from './defaults.ts';
export { default as eyes } from './eyes.ts';
export { folder } from './folder.ts';
export { github } from './github.ts';
export { box, local } from './runners.ts';

export const board = () => boardPlugin;
export const limits = () => limitsPlugin;
export const schedule = () => schedulePlugin;
