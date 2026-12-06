import { beforeAll, describe, expect, it } from 'vitest';
import { studioDependency, studioModule } from './studio.ts';

type CreateElement = (type: unknown, props?: object | null, ...children: unknown[]) => unknown;

const checks = {
  plain: { mode: 'block', run: 'npm test' },
  scored: { mode: 'warn', run: 'node score.mjs', returns: { properties: { score: { type: 'number' } } } },
  judged: { mode: 'stop', agent: 'reviewer' },
  piped: { mode: 'info', run: 'git log', agent: 'auditor' },
};
const step = { name: 'implement', does: { agent: 'implementor' }, checks: Object.keys(checks), tries: 1 };
const fixture = {
  id: 'kit/issue',
  workflow: { name: 'issue', path: 'issue.md', body: '', on: {}, checks: [], steps: [step] },
  checks,
  runs: [],
  roles: { implementor: { tools: ['folder.comment', 'git.push', 'workflow.back'], model: 'smart' } },
};

let render: (component: string, props: object) => string;

beforeAll(async () => {
  Object.assign(globalThis, { location: { pathname: '/', search: '', origin: 'http://127.0.0.1' } });
  const { createElement } = await studioDependency<{ createElement: CreateElement }>('react');
  const { renderToStaticMarkup } = await studioDependency<{ renderToStaticMarkup: (node: unknown) => string }>(
    'react-dom/server'
  );
  const views = {
    ...(await studioModule<Record<string, unknown>>('graph/StepDetails.tsx')),
    ...(await studioModule<Record<string, unknown>>('graph/OpenedDetails.tsx')),
  };
  render = (component, props) => renderToStaticMarkup(createElement(views[component], props));
});

const text = (html: string) =>
  html
    .replace(/<span[^>]*role="tooltip"[^>]*>(.*?)<\/span>/g, ' [$1] ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/ ,/g, ',')
    .trim();

const decided = (html: string) => /decided by (.*?)(?: Script|$)/.exec(text(html))?.[1];
const judgeLinks = (html: string) => [...html.matchAll(/<button type="button"[^>]*>([^<]*)<\/button>/g)].map(m => m[1]);

describe('check explanations', () => {
  it('describes each kind of check in the step panel, with its judge link and gate', () => {
    const html = render('StepDetails', { fixture, step });
    expect(text(html).split(' – ').slice(1)).toEqual([
      'plain script [A script; exit 0 passes, and the output is the feedback.], block [A failure fails the try, and the output goes back as feedback.] script',
      'scored script [A script; its last line is the result, which passes when it matches pass and the script exits 0.], warn [A failure is recorded and never holds the step.] script',
      'judged judged by [reviewer judges the diff, which records its result with the result tool; it passes when it matches pass.] reviewer, stop [A failure stops the run.] judge',
      'piped script, judged by [The script runs and its output goes to auditor, which records its result with the result tool; it passes when it matches pass.] auditor, info [Never fails; the result is only recorded.] script judge',
    ]);
    expect(judgeLinks(html)).toEqual(expect.arrayContaining(['reviewer', 'auditor']));
  });

  it('describes each check in its own panel, linking its judge', () => {
    const panel = (name: string) => render('CheckDetails', { fixture, path: `issue/implement/check:${name}`, name });
    expect(Object.keys(checks).map(name => decided(panel(name)))).toEqual([
      'script [A script; exit 0 passes, and the output is the feedback.]',
      'script [A script; its last line is the result, which passes when it matches pass and the script exits 0.]',
      'judged by [reviewer judges the diff, which records its result with the result tool; it passes when it matches pass.] reviewer',
      'script, judged by [The script runs and its output goes to auditor, which records its result with the result tool; it passes when it matches pass.] auditor',
    ]);
    expect(judgeLinks(panel('judged'))).toContain('reviewer');
    expect(judgeLinks(panel('piped'))).toContain('auditor');
  });

  it('says so when the opened check is not in the graph', () => {
    const html = render('CheckDetails', { fixture, path: 'issue/implement/check:gone', name: 'gone' });
    expect(text(html)).toBe('The graph has no check gone.');
  });

  it("names the step agent's model and tracker writes with the file that sets them", () => {
    const html = text(render('StepDetails', { fixture, step }));
    expect(html).toContain('smart, set by model in agents/implementor.md');
    expect(html).toContain('comment, push, set by tools in agents/implementor.md');
  });
});
