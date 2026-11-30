import { Effect, Layer } from 'effect';
import { makePlugin } from '@jannik-stacks/agi/plugins';
import { makeReadHandlers, Tracker, type TrackerSetup } from '@jannik-stacks/agi/trackers';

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

const makeMemoTracker = (as = 'memo') =>
  Layer.succeed(
    Tracker,
    Tracker.of({
      plugin: 'memo',
      writes: {
        'subject.findWrite': () => Effect.succeed(undefined),
        'subject.write': ({ proposal }, { subject }) =>
          Effect.sync(() => {
            if (proposal.kind === 'issue') {
              const { title, body, labels = [] } = proposal;
              notes.push({ number: notes.length + 1, title, body, labels, author: as, state: 'open', comments: [] });
              return { proposal, ok: true, id: String(notes.length) };
            }
            if (proposal.kind === 'comment') {
              notes[Number(subject.id) - 1]!.comments.push(proposal.body);
              return { proposal, ok: true };
            }
            return { proposal, ok: false, reason: `memo cannot ${proposal.kind}` };
          }),
      },
    })
  );

export const memo = () =>
  makePlugin({
    name: 'memo',
    handles: makeReadHandlers({
      read: ({ id }) => Effect.succeed({ ...toIssue(notes[Number(id) - 1]!), events: [] }),
      find: ({ query }) => Effect.succeed(query === undefined ? notes.map(toIssue) : []),
      events: () => Effect.succeed([]),
      base: () => Effect.succeed('main'),
    }),
    tracker: (): TrackerSetup => ({
      layer: () => makeMemoTracker(),
      writeAs: as => makeMemoTracker(as),
      origin: { origin: 'memo:' },
      close: async (_, n) => {
        const note = notes[n - 1];
        if (note?.state !== 'open') return [];
        note.state = 'closed';
        return [n];
      },
    }),
  });
