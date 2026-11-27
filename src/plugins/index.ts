import { none, password, token } from './auths.ts';
import { board } from './board.ts';
import { comments } from './comments.ts';
import { defaults } from './defaults.ts';
import { eyes } from './eyes.ts';
import { folder } from './folder.ts';
import { github } from './github.ts';
import { limits } from './limits.ts';
import { box, local } from './runners.ts';

export const plugins = [github, folder, local, box, none, token, password, comments, defaults, eyes, board, limits];
