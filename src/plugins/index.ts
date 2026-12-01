import boardPlugin from './board.ts';
import defaultsPlugin from './defaults.ts';
import limitsPlugin from './limits.ts';
import schedulePlugin from './schedule.ts';
import { defineShipped } from './describe.ts';

export { none, password, token } from './auths.ts';
export { comments } from './comments.ts';
export { default as eyes } from './eyes.ts';
export { github } from './github.ts';
export { box, local } from './runners.ts';

export const board = () => defineShipped(boardPlugin);
export const defaults = () => defineShipped(defaultsPlugin);
export const limits = () => defineShipped(limitsPlugin);
export const schedule = () => defineShipped(schedulePlugin);
