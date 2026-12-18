import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const message = readFileSync(process.argv[2], 'utf8')
  .split('\n')
  .filter(line => !line.startsWith('#'))
  .join('\n')
  .trim();
const drafts = join(mkdtempSync(join(tmpdir(), 'agentgraph-msg-')), 'drafts.json');
writeFileSync(drafts, JSON.stringify([{ plugin: 'git', draft: { kind: 'push', branch: 'HEAD', message } }]));
const scripts = join(import.meta.dirname, '..', 'examples', 'agentgraph', 'scripts');
const env = { ...process.env, AGENTGRAPH_DRAFTS: drafts, AGENTGRAPH_BASE: '' };
const failed = ['pr-text.mjs', 'hygiene.mjs'].filter(
  script => spawnSync('node', [join(scripts, script)], { env, stdio: 'inherit' }).status !== 0
);
process.exit(failed.length ? 1 : 0);
