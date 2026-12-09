import { Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { definePlugin, engine, Refused, type RunView } from '@jannik-stacks/agi/plugins';

export const ReadComment = Rpc.make('comments.readComment', {
  payload: {
    instance: Schema.String,
    subject: Schema.String,
    body: Schema.String,
    actor: Schema.optionalKey(Schema.String),
    comment: Schema.optionalKey(Schema.String),
    at: Schema.optionalKey(Schema.String),
    edited: Schema.optionalKey(Schema.String),
    branch: Schema.optionalKey(Schema.String),
  },
  success: Schema.Struct({ command: Schema.optionalKey(Schema.String), refused: Schema.optionalKey(Schema.String) }),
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

const isParked = (run: Pick<typeof RunView.Type, 'status' | 'retried' | 'waiting'>) =>
  run.status === 'waiting' && run.retried === true && run.waiting !== undefined && 'on' in run.waiting && run.waiting.on === 'engine';

const isLive = (run: { status: string }) => run.status === 'running' || run.status === 'waiting';

const checkAllowed = (commands: Record<string, unknown> | undefined, name: string, actor?: string) => {
  const allowed = commands?.[name] ?? true;
  if (allowed === false) return `${name} is turned off here`;
  if (Array.isArray(allowed) && !(actor && allowed.includes(actor))) return `Only ${allowed.join(', ')} may use ${name}`;
  return undefined;
};

export const comments = () =>
  definePlugin({
    name: 'comments',
    handles: [ReadComment],
    hooks: {
      'comments.readComment': async ({ instance, subject, body, actor, comment, at, edited, branch }, { call }) => {
        const command = parseCommand(body);
        if (!command) return {};
        const served = (await call(engine.readInstances, undefined)).find(i => i.name === instance);
        const picks = Object.entries(served?.on ?? {})
          .filter(([, triggers]) => 'issue_comment' in triggers)
          .map(([name]) => name);
        const [first = 'answer', ...rest] = command.words;
        const workflow = picks.includes(first) ? first : undefined;
        const [verb = 'answer', step, ...extra] = workflow ? rest : [first, ...rest];
        if (!verbs.has(verb)) return { refused: `${verb} is not a verb. Use ${[...verbs].join(', ')} or a workflow name.` };
        if (extra.length > 0 || (step !== undefined && verb !== 'restart' && verb !== 'resume'))
          return {
            refused: `${verb} takes no more parts than ${verb === 'restart' ? 'a step' : verb === 'resume' ? 'a run id' : 'its text'}`,
          };
        const denied = [workflow, verb === 'answer' ? undefined : verb]
          .map(name => name && checkAllowed(served?.commands, name, actor))
          .find(Boolean);
        if (denied) return { refused: denied };
        const { text } = command;
        const pulled =
          branch && served?.tracker
            ? (await call(engine.listRuns, { instance })).filter(
                r => r.subject?.plugin === served.tracker?.plugin && r.branch === branch
              )
            : [];
        const listed = pulled.length
          ? pulled
          : served?.tracker
            ? await call(engine.listRuns, { instance, subject: { plugin: served.tracker.plugin, id: subject } })
            : [];
        const runs = listed
          .filter(r => at === undefined || Date.parse(r.started) < Date.parse(at))
          .toSorted((a, b) => a.started.localeCompare(b.started));
        const by = {
          instance,
          ...(actor && { actor }),
          ...(at && { at }),
          ...(comment && { key: `${subject}:${comment}${edited ? `:${edited}` : ''}` }),
          ...(/^[1-9]\d*$/.test(subject) && { reply: Number(subject) }),
        };
        const identity = { ...(comment && { comment }) };
        const send = (work: () => Promise<unknown>, done: string) =>
          work().then(
            () => ({ command: done }),
            (e: unknown) => {
              if (!(e instanceof Refused) || e.busy) throw e;
              return { refused: e.reason };
            }
          );
        if (verb === 'resume') {
          const parked = step
            ? (await call(engine.listRuns, { instance })).find(r => r.id === step)
            : runs.findLast(r => isParked(r) && (!workflow || r.workflow === workflow));
          if (!parked || !isParked(parked)) return { refused: `no parked run to resume${step ? ` named ${step}` : ''}` };
          if (text) return send(() => call(engine.tellRun, { ...by, id: parked.id, text, ...identity }), verb);
          return send(() => call(engine.resumeRun, { ...by, id: parked.id }), verb);
        }
        const work = runs.filter(r => r.workflow !== served?.router || r.workflow === workflow);
        const pool = work.length > 0 ? work : runs;
        const ofWorkflow = workflow ? pool.filter(r => r.workflow === workflow) : pool;
        const hears = (r: (typeof runs)[number]) =>
          verb !== 'answer' || !served?.router || picks.includes(r.workflow) || isParked(r);
        const run = ofWorkflow.findLast(r => isLive(r) && hears(r)) ?? (verb === 'answer' ? undefined : ofWorkflow.at(-1));
        if (edited && ((!run && verb === 'answer') || verb === 'restart')) return {};
        if (!run && verb === 'answer') {
          if (listed.length > runs.length) return {};
          const start = workflow ?? picks.find(name => name === pool.at(-1)?.workflow) ?? picks[0];
          if (!start) return { refused: 'there is no comment workflow to start' };
          const from = { ...(at && { at }), ...(by.key && { key: by.key }), ...(actor && { actor }), ...identity };
          return send(() => call(engine.startRun, { instance, workflow: start, subject, text: text || body, ...from }), start);
        }
        if (!run) return { refused: `there is no run on ${subject}` };
        const to = { ...by, id: run.id };
        const done = workflow ?? verb;
        if (verb === 'answer') {
          if (!text) return { refused: 'say what to tell the run after the command' };
          return send(() => call(engine.tellRun, { ...to, text, ...identity }), done);
        }
        if (verb === 'stop') return send(() => call(engine.stopRun, { ...to, why: text || 'a human said stop' }), done);
        if (verb === 'cancel')
          return send(() => call(engine.endSession, { ...to, why: text || 'a human cancelled it' }), done);
        if (verb === 'restart') return send(() => call(engine.restartRun, { ...to, ...(step && { step }) }), done);
        const [move = '', ...why] = text.split(/\s+/);
        if (move !== 'pass' && move !== 'back') return { refused: 'move takes pass or back' };
        return send(() => call(engine.moveRun, { ...to, move, ...(why.length > 0 && { why: why.join(' ') }) }), done);
      },
    },
  });
