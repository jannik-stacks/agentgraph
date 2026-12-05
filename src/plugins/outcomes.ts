import { Schema } from 'effect';
import type { RequestContext } from '../define.ts';
import { findBranchPull } from '../event.ts';
import { readFileUnder, writeFileUnder } from '../read.ts';
import { engine, Refused, type RunView } from '../requests.ts';
import { FindSubjects, WriteSubject } from '../subjects.ts';

export const Ensure = Schema.Struct({ ensure: Schema.optionalKey(Schema.Array(Schema.Literal('openPr'))) });

const OpenPr = Schema.Struct({ title: Schema.NonEmptyString, body: Schema.String });

type View = typeof RunView.Type;
type Context = Pick<RequestContext<unknown>, 'call' | 'files'>;
type Stored = { step?: string; ensure?: readonly 'openPr'[]; openPr?: typeof OpenPr.Type };

const storedPath = (run: View) => `outcomes/${run.id}.json`;

const readStored = async (dir: string, run: View): Promise<Stored> =>
  JSON.parse((await readFileUnder(dir, storedPath(run))) ?? '{}');

const writeStored = (dir: string, run: View, stored: Stored) =>
  writeFileUnder(dir, storedPath(run), JSON.stringify(stored));

const readPlace = (run: View) => {
  const base = run.checkout?.base;
  if (!run.branch || !base) throw new Refused({ reason: `run ${run.id} has no branch to open a pull request from` });
  return { branch: run.branch, base };
};

const findPr = async (run: View, { call }: Context) => {
  const { branch } = readPlace(run);
  return findBranchPull(await call(FindSubjects, { state: 'open', branch }), branch);
};

const openPr = async (run: View, draft: Stored['openPr'], by: 'agent' | 'plugin', context: Context) => {
  const { branch, base } = readPlace(run);
  const n = run.subject.id;
  const { title, body } = draft ?? { title: run.title ?? `#${n}`, body: `Closes #${n}` };
  const applied = await context.call(WriteSubject, { proposal: { kind: 'pull_request', branch, base, title, body } });
  if (!applied.ok) throw new Error(`pull request from ${branch}: ${applied.reason ?? 'refused'}`);
  const pr = await findPr(run, context);
  await context.call(engine.writeTrace, {
    id: run.id,
    ...(run.instance !== undefined && { instance: run.instance }),
    data: { tool: 'openPr', by, ...(pr && { pr: pr.number }) },
  });
};

const isPassed = ({ status, step, steps = [] }: View, from: string) =>
  status === 'done' || steps.indexOf(step) > steps.indexOf(from);

export const outcomeTools = {
  openPr: {
    description:
      'Open a pull request from this run branch. It opens with this title and body when the step passes; call it again to change them.',
    input: OpenPr,
    run: async (input: typeof OpenPr.Type, { run, files }: Context & { run: View }) => {
      const { branch, base } = readPlace(run);
      const stored = await readStored(files.dir, run);
      await writeStored(files.dir, run, { ...stored, step: run.step, openPr: input });
      return `The pull request from ${branch} into ${base} opens when the ${run.step} step passes.`;
    },
  },
};

export const ensureOutcomes = async (
  run: View,
  context: Context & { ensure?: readonly 'openPr'[] | undefined; log: (line: string) => void }
) => {
  const { step, ensure, openPr: draft } = await readStored(context.files.dir, run);
  if (step === run.step) return;
  if (step !== undefined && isPassed(run, step)) {
    const ended = { ...run, step };
    try {
      if (draft) await openPr(ended, draft, 'agent', context);
      if (ensure?.includes('openPr') && !(await findPr(ended, context)))
        await openPr(ended, undefined, 'plugin', context);
    } catch (e) {
      context.log(`outcomes of run ${run.id} step ${step}: ${String(e)}`);
    }
  }
  await writeStored(context.files.dir, run, { step: run.step, ...(context.ensure && { ensure: context.ensure }) });
};
