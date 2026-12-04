import { Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { definePlugin, engine, Refused } from '@jannik-stacks/agi/plugins';

// actor, commands and router are optional: the author, the instance's command settings, and the workflow comments skip while another has a run
export const ReadComment = Rpc.make('comments.readComment', {
  payload: {
    instance: Schema.String,
    subject: Schema.String,
    body: Schema.String,
    actor: Schema.optionalKey(Schema.String),
    router: Schema.optionalKey(Schema.String),
    commands: Schema.optionalKey(Schema.Record(Schema.String, Schema.Union([Schema.Boolean, Schema.Array(Schema.String)]))),
  },
  success: Schema.Struct({ command: Schema.optionalKey(Schema.String) }),
  error: Refused,
});

const verbs = new Set(['answer', 'stop', 'cancel', 'restart', 'resume', 'move']);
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

const isParked = (run: { status: string; retried?: boolean; waiting?: { on?: string } }) =>
  run.status === 'waiting' && run.retried === true && run.waiting?.on === 'engine';

const isLive = (run: { status: string }) => run.status === 'running' || run.status === 'waiting';

export const comments = () =>
  definePlugin({
    name: 'comments',
    handles: [ReadComment],
    hooks: {
      'comments.readComment': async ({ instance, subject, body, actor, commands, router }, { call }) => {
        const command = parseCommand(body);
        if (!command) return {};
        const picks = Object.entries((await call(engine.readInstances, undefined)).find(i => i.name === instance)?.on ?? {})
          .filter(([, triggers]) => 'issue_comment' in triggers)
          .map(([name]) => name);
        const [first = 'answer', ...rest] = command.words;
        const workflow = picks.includes(first) ? first : undefined;
        const [verb = 'answer', step, ...extra] = workflow ? rest : [first, ...rest];
        if (!verbs.has(verb))
          throw new Refused({ reason: `${verb} is not a verb. Use ${[...verbs].join(', ')} or a workflow name.` });
        if (extra.length > 0 || (step !== undefined && verb !== 'restart' && verb !== 'resume'))
          throw new Refused({ reason: `${verb} takes no more parts than ${verb === 'restart' ? 'a step' : verb === 'resume' ? 'a run id' : 'its text'}` });
        for (const name of [workflow, verb === 'answer' ? undefined : verb]) {
          const allowed = commands?.[name ?? ''] ?? true;
          if (allowed === false) throw new Refused({ reason: `${name} is turned off here` });
          if (typeof allowed !== 'boolean' && !(actor && allowed.includes(actor)))
            throw new Refused({ reason: `Only ${allowed.join(', ')} may use ${name}` });
        }
        const { text } = command;
        const runs = (await call(engine.listRuns, { instance, subject })).toSorted((a, b) =>
          a.started.localeCompare(b.started)
        );
        if (verb === 'resume') {
          const parked = step ? (await call(engine.listRuns, { instance })).find(r => r.id === step) : runs.findLast(isParked);
          if (!parked || !isParked(parked)) throw new Refused({ reason: `no parked run to resume${step ? ` named ${step}` : ''}` });
          await call(engine.tellRun, { id: parked.id, instance, text: text || 'retry' });
          return { command: verb };
        }
        const work = runs.filter(r => r.workflow !== router || r.workflow === workflow);
        const pool = work.length > 0 ? work : runs;
        const ofWorkflow = workflow ? pool.filter(r => r.workflow === workflow) : pool;
        const run = ofWorkflow.findLast(isLive) ?? (verb === 'answer' ? undefined : ofWorkflow.at(-1));
        if (!run && verb === 'answer') {
          const start = workflow ?? (picks.find(name => name === pool.at(-1)?.workflow) ?? picks[0]);
          if (!start) throw new Refused({ reason: 'there is no comment workflow to start' });
          await call(engine.startRun, { instance, workflow: start, subject, ...(text && { text }) });
          return { command: start };
        }
        if (!run) throw new Refused({ reason: `there is no run on ${subject}` });
        const to = { id: run.id, instance };
        if (verb === 'answer') {
          if (!text) throw new Refused({ reason: 'say what to tell the run after the command' });
          await call(engine.tellRun, { ...to, text });
        } else if (verb === 'stop') await call(engine.stopRun, { ...to, why: text || 'a human said stop' });
        else if (verb === 'cancel') await call(engine.endSession, { ...to, why: text || 'a human cancelled it' });
        else if (verb === 'restart') await call(engine.restartRun, { ...to, ...(step && { step }) });
        else {
          const [move = '', ...why] = text.split(/\s+/);
          if (move !== 'pass' && move !== 'back') throw new Refused({ reason: 'move takes pass or back' });
          await call(engine.moveRun, { ...to, move, ...(why.length > 0 && { why: why.join(' ') }) });
        }
        return { command: workflow ?? verb };
      },
    },
  });
