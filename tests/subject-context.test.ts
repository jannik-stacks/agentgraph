import { Effect } from 'effect';
import { expect, it } from 'vitest';
import type { RequestHost } from '../src/define.ts';
import { makeSubjectHandlers } from '../src/plugins/subjects.ts';

const issue = (number: number, body: string) => ({
  number,
  title: `Subject ${number}`,
  body,
  state: 'closed' as const,
  labels: [],
  author: 'morgan',
  url: `https://example.com/${number}`,
  events: [],
});
const gain = { base: 'main', from: 'a'.repeat(40), onto: 'b'.repeat(40), log: 'fix (#21)\nfeat (#22)', diff: '' };
const render = (read: (n: number) => ReturnType<typeof Effect.succeed<ReturnType<typeof issue>>>) =>
  makeSubjectHandlers({ read: (_, host) => read(Number(host.subject.id)) })['subject.context']!.hook({ gain }, {
    subject: { plugin: 'memo', id: '7' },
  } as unknown as RequestHost) as Promise<{ gain?: string }>;

it('leaves out a referenced subject whose read throws and renders the rest', async () => {
  const rendered = await render(n => {
    if (n === 21) throw new Error('boom');
    return Effect.succeed(issue(n, 'Kept.'));
  });
  expect(rendered.gain).toContain('### #22 Subject 22 (issue)');
  expect(rendered.gain).not.toContain('#21 Subject');
});

it('leaves out a referenced subject whose read dies and renders the rest', async () => {
  const rendered = await render(n => (n === 21 ? Effect.die('boom') : Effect.succeed(issue(n, 'Kept.'))));
  expect(rendered.gain).toContain('### #22 Subject 22 (issue)');
});
