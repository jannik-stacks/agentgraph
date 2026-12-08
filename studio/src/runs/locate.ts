import { Effect, Schema, Stream } from 'effect';
import type { Store } from '../../../src/store.ts';
import type { Run } from '../../../src/record.ts';
import { isIssueLinkSource } from '../../../src/plugins/next.ts';

const Query = Schema.Struct({ gh: Schema.Trim.check(Schema.isNonEmpty()) });

export type Located = { run: string; step: string; at: string } | { issue: string };

export const findLinkedRun = (input: unknown, store: Pick<Store['Service'], 'list' | 'read'>) =>
  Effect.gen(function* () {
    const { gh } = yield* Schema.decodeUnknownEffect(Query)(input);
    const id = /(?:#discussion_r|#issuecomment-|#r|^)(\d+)$/.exec(gh)?.[1];
    const url = gh.replace(/\/+$/, '');
    let found: { run: Run; step: string; at: string } | undefined;
    for (const run of (yield* store.list()).filter(run => isIssueLinkSource(run.subject)))
      for (const line of yield* Stream.runCollect(store.read(run.id))) {
        if (!('applied' in line)) continue;
        const { applied: a } = line;
        if (a.url !== url && !(id && a.proposal.kind === 'comment' && a.id === id)) continue;
        const at = a.at ?? line.at;
        if (!found || at > found.at) found = { run, step: line.step, at };
      }
    if (found && id) return { run: found.run.id, step: found.step, at: found.at };
    const issue = found?.run.subject.id ?? /\/(?:issues|pull)\/(\d+)(?:[/?#]|$)/.exec(gh)?.[1];
    return issue ? { issue } : undefined;
  });
