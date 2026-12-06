import { Effect } from 'effect';
import { definePlugin } from '@jannik-stacks/agi/plugins';
import { makeSubjectHandlers } from '@jannik-stacks/agi/trackers';

type Note = {
  number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  labels: string[];
  author: string;
  comments: string[];
};

const notes = ((globalThis as { memoNotes?: Note[] }).memoNotes ??= []);

const toIssue = ({ comments: _, ...note }: Note) => ({ ...note, url: `memo:${note.number}` });

export const memo = () =>
  definePlugin({
    name: 'memo',
    handlers: makeSubjectHandlers({
      read: (_, { subject }) => Effect.succeed({ ...toIssue(notes[Number(subject.id) - 1]!), events: [] }),
      find: ({ query }) => Effect.succeed(query === undefined ? notes.map(toIssue) : []),
      events: () => Effect.succeed([]),
      base: () => Effect.succeed('main'),
      tracker: () => Effect.succeed({ origin: 'memo:', local: true as const }),
      findWrite: () => Effect.succeed(undefined),
      close: (_, { subject }) =>
        Effect.sync(() => {
          const n = Number(subject.id);
          const note = notes[n - 1];
          if (note?.state !== 'open') return [];
          note.state = 'closed';
          return [n];
        }),
      write: ({ proposal }, { subject, tracker }) =>
        Effect.sync(() => {
          if (proposal.kind === 'issue') {
            const { title, body, labels = [] } = proposal;
            const author = tracker?.as ?? 'memo';
            notes.push({ number: notes.length + 1, title, body, labels, author, state: 'open', comments: [] });
            return { proposal, ok: true, id: String(notes.length) };
          }
          if (proposal.kind === 'comment') {
            notes[Number(subject.id) - 1]!.comments.push(proposal.body);
            return { proposal, ok: true };
          }
          return { proposal, ok: false, reason: `memo cannot ${proposal.kind}` };
        }),
    }),
  });
