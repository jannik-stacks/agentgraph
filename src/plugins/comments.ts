import type { EventCall } from '../event.ts';
import { makePlugin } from '../plugin.ts';
import { Move } from '../event.ts';
import { IssueTrigger } from './defaults.ts';

const marks = ['/agent', '@agent'];
const mark = new RegExp(`(?<![\\w./-])(?:${marks.map(RegExp.escape).join('|')})(?![\\w/-])`, 'i');
const texts: Record<string, string> = { answer: 'text', start: 'text', stop: 'why' };
const natives: Record<string, string> = {
  start: 'To start a run, add its trigger label.',
  stop: 'To stop a run, remove its trigger label or close the issue.',
  resume: 'To go on with a paused run, remove its trigger label and add it again, or answer it with /agent.',
};

const parseRequest = (body: string) => {
  const command = /^:(\S+)/.exec(body)?.[1];
  const text = body.slice(command === undefined ? 0 : command.length + 1).replace(/^[\s,:]+/, '');
  return { command, text: text.trim() };
};

const findRequest = (body: string) => {
  let fenced = false;
  let offset = 0;
  for (const line of body.split('\n')) {
    const start = offset;
    offset += line.length + 1;
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced || /^\s*>/.test(line)) continue;
    const found = mark.exec(line);
    if (!found) continue;
    const { command, text } = parseRequest(body.slice(start + found.index + found[0].length));
    const before = body.slice(0, start + found.index).trimEnd();
    return { command, text: `${before} ${text}`.trim().replace(/^:+/, '') };
  }
  return undefined;
};

export const comments = () =>
  makePlugin({
    name: 'comments',
    triggers: {
      issue_comment: { settingsSchema: IssueTrigger },
      comment: {
        settingsSchema: Move,
        move: (m, move) => (m.kind === 'comment' ? (move ?? (m.call && 'answer')) : undefined),
      },
    },
    syntax: {
      match: (event, { workflows }) => {
        const request = event.kind === 'comment' && event.comment ? findRequest(event.comment.body) : undefined;
        if (!request) return undefined;
        const words = request.command?.split(':') ?? [];
        const workflow = workflows.includes(words[0] ?? '') ? words.shift() : undefined;
        const [verb = 'answer', step, ...extra] = words;
        const text = texts[verb];
        return {
          verb: extra.length ? request.command! : verb,
          ...(workflow !== undefined && { workflow }),
          input: { ...(step !== undefined && { step }), ...(text && { [text]: request.text }) },
        } satisfies EventCall;
      },
      verbs: ['answer', 'cancel', 'restart'],
      refuse: (why, event) => [why, natives[event.call?.verb ?? '']].filter(Boolean).join(' '),
      format: ({ verb, workflow, input = {} }) => {
        const words = [workflow, verb === 'answer' ? undefined : verb, input.step].filter(w => w !== undefined);
        const text = input.text ?? input.why;
        return `/agent${words.map(w => `:${w}`).join('')}${text ? ` ${text}` : ''}`;
      },
    },
  });
