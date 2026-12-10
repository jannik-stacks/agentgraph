import { join } from 'node:path';
import type { Schema } from 'effect';
import { readFileUnder, writeFileUnder } from '../read.ts';
import { Refused, type RunRecordView } from '../requests.ts';
import { isOnSubject } from '../record.ts';

type Place = Pick<typeof RunRecordView.Type, 'id' | 'instance' | 'attempt'>;
type Kept<D> = { attempt: string; draft: D };

const locks = new Map<string, Promise<unknown>>();

export const runLocked = <A>(key: string, run: () => Promise<A>) => {
  const next = (locks.get(key) ?? Promise.resolve()).then(run, run);
  locks.set(
    key,
    next.catch(() => {})
  );
  return next;
};

const getPath = (run: Place) => join('drafts', run.instance ?? '', `${run.id}.json`);

const changeKept = <D, A>(dir: string, run: Place, change: (kept: Kept<D>[]) => { kept: Kept<D>[]; value: A }) =>
  runLocked(`${dir}#${run.instance}#${run.id}`, async () => {
    const before: Kept<D>[] = JSON.parse((await readFileUnder(dir, getPath(run))) ?? '[]');
    const { kept, value } = change(before);
    await writeFileUnder(dir, getPath(run), JSON.stringify(kept));
    return value;
  });

export const writeDraft = <D>(dir: string, run: Place, draft: D, replaces: (older: D) => boolean = () => false) => {
  const { attempt } = run;
  if (!attempt) throw new Refused({ reason: `run ${run.id} has no attempt in progress` });
  return changeKept<D, void>(dir, run, kept => ({
    kept: [...kept.filter(k => k.attempt !== attempt || !replaces(k.draft)), { attempt, draft }],
    value: undefined,
  }));
};

export const takeDrafts = <D>(dir: string, run: Place) =>
  run.attempt
    ? changeKept<D, D[]>(dir, run, kept => {
        const own = kept.filter(k => k.attempt === run.attempt);
        return { kept: own, value: own.map(k => k.draft) };
      })
    : Promise.resolve([]);

export const makeDraftTool = <I, D extends { kind: string }>(
  description: string,
  input: Schema.Codec<I, unknown>,
  make: (input: I, run: typeof RunRecordView.Type) => D,
  replaces: (older: D) => boolean = () => false
) => ({
  description: `${description} It takes effect when the engine accepts this session's work.`,
  input,
  run: async (given: I, { run, files }: { run: typeof RunRecordView.Type; files: { dir: string } }) => {
    const draft = make(given, run);
    if ((!isOnSubject(run) || run.workspace) && draft.kind !== 'ask' && draft.kind !== 'back')
      throw new Refused({ reason: 'this workspace does not yet support that draft action' });
    await writeDraft(files.dir, run, draft, older => older.kind === draft.kind && replaces(older));
    return `The ${draft.kind} takes effect when the engine accepts this session's work.`;
  },
});

export const takeRunDrafts = async ({ run }: { run: Place }, { files }: { files: { dir: string } }) => ({
  drafts: await takeDrafts(files.dir, run),
});
