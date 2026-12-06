import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const limitsPath = join(root, 'bin/ratchets.json');
const code = ['src', 'harnesses', 'bin', 'bench', 'tune', 'studio/src'];
const inputs = path =>
  ['src/settings.ts', 'src/workflow.ts', 'src/plugin.ts', 'src/run/events.ts'].includes(path) ||
  path.startsWith('src/plugins/');
const engine = path => path.startsWith('src/') && !path.startsWith('src/plugins/');

const readPaths = dirs =>
  dirs
    .filter(dir => existsSync(join(root, dir)))
    .flatMap(dir => readdirSync(join(root, dir), { recursive: true }).map(file => join(dir, file)))
    .filter(
      path => /\.(ts|tsx|mjs)$/.test(path) && !/node_modules|\.test\.ts$/.test(path) && path !== 'bin/ratchets.mjs'
    );
const readLines = path => readFileSync(join(root, path), 'utf8').split('\n');
const findHits = (paths, pattern) => {
  const hits = paths.flatMap(path =>
    readLines(path).flatMap((text, i) => (pattern.test(text) ? [`${path}:${i + 1}`] : []))
  );
  return { n: hits.length, examples: hits };
};

const ratchets = {
  'internal-tags': {
    count: () => findHits(readPaths(code), /@internal\b/),
    fix: 'test through the public path and drop the export; knip --production reports an export only tests use',
  },
  'tracker-words': {
    count: () =>
      findHits(readPaths(['src']).filter(engine), /github|pull request|octokit|\b(board|column|milestone)\b/i),
    fix: 'move tracker words into the tracker plugin under src/plugins',
  },
  'engine-tracker-lines': {
    count: () => findHits(readPaths(['src']).filter(engine), /issue|pull|comment|label/i),
    fix: 'move issue, pull request, comment and label handling into the tracker plugin under src/plugins',
  },
  'studio-cli-tracker-words': {
    count: () => findHits(readPaths(['studio/src', 'bin']), /github|pull request|octokit|pull_request|issue_comment/i),
    fix: 'move tracker words into the tracker plugin under src/plugins',
  },
  'engine-lines': {
    count: () => {
      const files = readPaths(['src'])
        .filter(engine)
        .map(path => [path, readLines(path).length - 1])
        .toSorted((a, b) => b[1] - a[1]);
      return { n: files.reduce((sum, [, n]) => sum + n, 0), examples: files.map(([path, n]) => `${path} (${n})`) };
    },
    fix: 'delete or merge as many engine lines as you add, or move the code into a plugin',
  },
  'paragraph-join': {
    count: () =>
      findHits(readPaths(code), /^(?!export const formatParagraphs\b).*\.filter\(Boolean\)\.join\('\\n\\n'\)/),
    fix: 'call formatParagraphs from src/workflow.ts',
  },
  'record-check': {
    count: () =>
      findHits(
        readPaths(code).filter(path => path !== 'src/meta.ts'),
        /typeof (\w+) === 'object' && \1 !== null && !Array\.isArray\(\1\)/
      ),
    fix: 'call isRecord from src/meta.ts',
  },
  'bare-number': {
    count: () => findHits(readPaths(['src']).filter(inputs), /\bSchema\.Number\b/),
    fix: 'decode settings and hook numbers with Schema.Finite or Schema.Int and a bound such as Schema.isGreaterThan(0)',
  },
};

const compareRatchet = (name, { n, examples }, limit, fix) => {
  if (n > limit)
    return `${name}: ${n}, over the limit of ${limit} in bin/ratchets.json, for example ${examples.slice(0, 3).join(', ')}. Fix: ${fix}.`;
  if (n < limit) return `${name}: ${n}, under the limit of ${limit}; run node bin/ratchets.mjs --write to lower it.`;
};

if (process.argv[1] === import.meta.filename) {
  const limits = JSON.parse(readFileSync(limitsPath, 'utf8'));
  const write = process.argv.includes('--write');
  const counts = Object.fromEntries(Object.entries(ratchets).map(([name, r]) => [name, r.count()]));
  const problems = Object.entries(ratchets).flatMap(([name, { fix }]) => {
    const problem = compareRatchet(name, counts[name], limits[name] ?? 0, fix);
    return problem && !(write && counts[name].n < limits[name]) ? [problem] : [];
  });
  if (write)
    writeFileSync(
      limitsPath,
      JSON.stringify(
        Object.fromEntries(Object.entries(limits).map(([k, v]) => [k, Math.min(v, counts[k]?.n ?? v)])),
        null,
        2
      ) + '\n'
    );
  for (const problem of problems) console.log(problem);
  process.exit(problems.length ? 1 : 0);
}
