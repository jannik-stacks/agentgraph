import { describe, expect, it } from 'vitest';
import { comments } from '../examples/plugins/comments.ts';
import { comment, makeTestEvent } from './world.ts';

const { match, format } = comments().syntax!;
const read = (body: string) => match(comment(7, 'morgan', true, body, ''), { workflows: ['plan', 'plan.more'] });

describe('the comments example', () => {
  it.each([
    ['/agent stop doing X and do Y', 'stop doing X and do Y'],
    ['/agent restart is fine, just fix the test', 'restart is fine, just fix the test'],
    ['/agent cancel that, use v2', 'cancel that, use v2'],
    ['/agent: stop here', 'stop here'],
    ['/agent :restart', 'restart'],
    ['@agent stop', 'stop'],
    ['please @agent use v2', 'please use v2'],
  ])('reads text after a space as an answer whatever its first word: %s', (body, text) => {
    expect(read(body)).toEqual({ verb: 'answer', input: { text } });
  });

  it.each([
    ['/agent:stop wrong issue', { verb: 'stop', input: { why: 'wrong issue' } }],
    ['/agent:resume', { verb: 'resume', input: {} }],
    ['/agent:restart:implement.more please', { verb: 'restart', input: { step: 'implement.more' } }],
    ['/agent:plan.more go', { verb: 'answer', workflow: 'plan.more', input: { text: 'go' } }],
    ['/agent:plan:restart:triage', { verb: 'restart', workflow: 'plan', input: { step: 'triage' } }],
    ['/agent:cancel:now:really', { verb: 'cancel:now:really', input: { step: 'now' } }],
  ])('reads a colon command as its whole token: %s', (body, call) => {
    expect(read(body)).toEqual(call);
  });

  it.each(['> /agent stop', '```\n/agent stop\n```', 'see docs/agent for more', 'thanks all'])(
    'skips quotes, fences and other words: %j',
    body => {
      expect(read(body)).toBeUndefined();
    }
  );

  it('reads only comments', () => {
    const label = makeTestEvent({ issue: 7, kind: 'label', actor: 'morgan', trusted: true, at: '', label: '/agent' });
    expect(match(label, { workflows: [] })).toBeUndefined();
  });

  it('writes a call back as the comment that makes it', () => {
    expect(
      [
        { verb: 'answer' },
        { verb: 'stop', input: { why: 'done' } },
        { verb: 'restart', workflow: 'plan', input: { step: 'triage' } },
      ].map(format)
    ).toEqual(['/agent', '/agent:stop done', '/agent:plan:restart:triage']);
  });
});
