import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Schema } from 'effect';
import { waitForLock } from '../owner.ts';
import { getSha } from '../hash.ts';
import { parseJson, readFileUnder, writeFileUnder } from '../read.ts';
import { ReplyPlace } from '../event.ts';

const Target = ReplyPlace.mapFields(fields => ({
  ...fields,
  under: Schema.optionalKey(Schema.NullOr(Schema.String)),
  answered: Schema.optionalKey(Schema.Literal(true)),
  at: Schema.optionalKey(Schema.String),
  trigger: Schema.optionalKey(Schema.String),
  rejected: Schema.optionalKey(Schema.Literal(true)),
}));
const Attempt = Schema.Struct({
  issue: Schema.Int,
  under: Schema.optionalKey(Schema.String),
  operation: Schema.String,
});
const Ledger = Schema.Struct({
  run: Schema.String,
  targets: Schema.Array(Target),
  attempts: Schema.Array(Attempt),
  done: Schema.optionalKey(Schema.Literal(true)),
  terminal: Schema.optionalKey(Schema.String),
});
type Target = typeof Target.Type;
type Attempt = typeof Attempt.Type;
const path = (run: string) => `thread-ledger/${getSha(run)}.json`;
const targetKey = (target: Target) => JSON.stringify([target.issue, target.id, target.trigger]);
export const takeThreadDelivery = (dir: string, run: string) => waitForLock(`thread-delivery-${getSha(run)}`, dir);

const change = async (dir: string, run: string, edit: (ledger: typeof Ledger.Type) => typeof Ledger.Type) => {
  const release = await waitForLock(`thread-${getSha(run)}`, dir);
  try {
    const text = await readFileUnder(dir, path(run));
    const previous = text ? parseJson(Ledger, text, 'thread ledger') : { run, targets: [], attempts: [] };
    await writeFileUnder(dir, path(run), JSON.stringify(edit(previous)));
  } finally {
    await release();
  }
};

export const writeThreadTargets = (dir: string, run: string, targets: readonly Target[], terminal?: string) =>
  change(dir, run, ledger => {
    const indexed = new Map(ledger.targets.map(t => [targetKey(t), t]));
    for (const target of targets)
      if (target.id) {
        const key = targetKey(target);
        const previous = indexed.get(key);
        const { rejected: _rejected, ...retry } = previous ?? {};
        indexed.set(key, {
          ...(target.trigger ? retry : previous),
          ...target,
          ...(target.under === null &&
            previous?.under !== undefined &&
            previous.under !== null && { under: previous.under }),
        });
      }
    const merged = [...indexed.values()];
    if (JSON.stringify(merged) === JSON.stringify(ledger.targets) && (!terminal || terminal === ledger.terminal))
      return ledger;
    const { done: _done, ...rest } = ledger;
    return { ...rest, targets: merged, ...(terminal && { terminal }) };
  });

export const writeThreadAttempt = (dir: string, run: string, attempt: Attempt) =>
  change(dir, run, ledger => ({
    ...ledger,
    attempts: [...ledger.attempts.filter(a => a.operation !== attempt.operation), attempt],
  }));

export const readThreadLedger = async (dir: string, run: string) => {
  const text = await readFileUnder(dir, path(run));
  return text ? parseJson(Ledger, text, 'thread ledger') : { run, targets: [], attempts: [] };
};

export const readThreadLedgers = async (dir: string) => {
  const names = await readdir(join(dir, 'thread-ledger')).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return Promise.all(
    names
      .filter(name => /^[a-f0-9]{64}\.json$/.test(name))
      .map(async name => {
        const text = await readFileUnder(dir, `thread-ledger/${name}`);
        if (text === undefined) throw new Error(`thread ledger ${name} disappeared`);
        return parseJson(Ledger, text, 'thread ledger');
      })
  );
};

export const writeThreadDone = (dir: string, run: string, expected: typeof Ledger.Type) =>
  change(dir, run, ledger =>
    JSON.stringify([ledger.targets, ledger.attempts]) === JSON.stringify([expected.targets, expected.attempts])
      ? { ...ledger, done: true }
      : ledger
  );

export const writeThreadRejected = (dir: string, run: string, trigger: string) =>
  change(dir, run, ledger => ({
    ...ledger,
    targets: ledger.targets.map(target => (target.trigger === trigger ? { ...target, rejected: true } : target)),
  }));
