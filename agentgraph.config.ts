import { claude } from './harnesses/claude.ts';
import { makeCodexHarness } from './harnesses/codex.ts';
import { opencode } from './harnesses/opencode.ts';
import { pi } from './harnesses/pi.ts';
import { makeProviders } from './harnesses/providers.ts';
import type { HarnessSettings } from './src/harnesses.ts';
import {
  board,
  box,
  comments,
  defaults,
  eyes,
  folder,
  github,
  limits,
  local,
  none,
  password,
  schedule,
  token,
} from './src/plugins/index.ts';

export default {
  harnesses: [opencode(), claude(), pi(), makeCodexHarness()],
  providers: makeProviders(),
  plugins: [
    github(),
    folder(),
    local(),
    box(),
    none(),
    token(),
    password(),
    comments(),
    defaults(),
    eyes(),
    board(),
    limits(),
    schedule(),
  ],
} satisfies HarnessSettings;
