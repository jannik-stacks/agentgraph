import { Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { definePlugin, engine, Refused } from '@jannik-stacks/agi/plugins';

export const ReadComment = Rpc.make('comments.readComment', {
  payload: {
    instance: Schema.String,
    subject: Schema.String,
    body: Schema.String,
    actor: Schema.optionalKey(Schema.String),
    commands: Schema.optionalKey(Schema.Record(Schema.String, Schema.Union([Schema.Boolean, Schema.Array(Schema.String)]))),
  },
  success: Schema.Struct({ command: Schema.optionalKey(Schema.String) }),
  error: Refused,
});

const verbs = new Set(['answer', 'stop', 'cancel', 'restart', 'move']);
const mark = /(?<![\w./-])(?:\/agent|@agent)(?![\w/-])/i;

const parseCommand = (body: string) => {
  let fenced = false;
  let offset = 0;
  for (const line of body.split('\n')) {
    const start = offset;
    offset += line.length + 1;
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced || /^\s*>/.test(line)) continue;
    const found = mark.exec(line);
    if (!found) continue;
    const after = body.slice(start + found.index + found[0].length);
    const [token, command] = /^:(\S+)/.exec(after) ?? [];
    const before = body.slice(0, start + found.index).trimEnd();
    const text = `${before} ${after.slice(token?.length ?? 0).replace(/^[\s,:]+/, '')}`.trim().replace(/^:+/, '');
    return { words: command?.split(':') ?? [], text };
  }
  return undefined;
};

export const comments = () =>
  definePlugin({
    name: 'comments',
    handles: [ReadComment],
    hooks: {
      'comments.readComment': async ({ instance, subject, body, actor, commands }, { call }) => {
        const command = parseCommand(body);
        if (!command) return {};
        const [name = 'answer', step, ...extra] = command.words;
        const { text } = command;
        if (extra.length > 0 || (step !== undefined && verbs.has(name) && name !== 'restart'))
          throw new Refused({ reason: `${name} takes no more parts than ${name === 'restart' ? 'a step' : 'its text'}` });
        const allowed = name === 'answer' ? true : (commands?.[name] ?? true);
        if (allowed === false) throw new Refused({ reason: `${name} is turned off here` });
        if (allowed !== true && !(actor && allowed.includes(actor)))
          throw new Refused({ reason: `Only ${allowed.join(', ')} may use ${name}` });
        if (!verbs.has(name)) {
          await call(engine.startRun, { instance, workflow: name, subject, ...(text && { text }) });
          return { command: name };
        }
        const runs = (await call(engine.listRuns, { instance, subject })).toSorted((a, b) =>
          a.started.localeCompare(b.started)
        );
        const run = runs.findLast(r => r.status === 'running' || r.status === 'waiting') ?? runs.at(-1);
        if (!run) throw new Refused({ reason: `there is no run on ${subject}` });
        const to = { id: run.id, instance };
        if (name === 'answer') {
          if (!text) throw new Refused({ reason: 'say what to tell the run after the command' });
          await call(engine.tellRun, { ...to, text });
        } else if (name === 'stop') await call(engine.stopRun, { ...to, why: text || 'a human said stop' });
        else if (name === 'cancel') await call(engine.endSession, { ...to, why: text || 'a human cancelled it' });
        else if (name === 'restart') await call(engine.restartRun, { ...to, ...(step && { step }) });
        else {
          const [move = '', ...why] = text.split(/\s+/);
          if (move !== 'pass' && move !== 'back') throw new Refused({ reason: 'move takes pass or back' });
          await call(engine.moveRun, { ...to, move, ...(why.length > 0 && { why: why.join(' ') }) });
        }
        return { command: name };
      },
    },
  });
