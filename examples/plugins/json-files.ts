import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { definePlugin, type Event, type Issue } from '@jannik-stacks/agi/plugins';
import { makeSubjectHandlers } from '@jannik-stacks/agi/trackers';
import { Effect } from 'effect';

type SubjectFile = Pick<Issue, 'title' | 'body' | 'labels' | 'author' | 'state'> & { events?: Event[] };

const readSubjects = (dir = '') =>
  readdirSync(dir)
    .filter(file => /^\d+\.json$/.test(file))
    .map(file => {
      const path = join(dir, file);
      const { events = [], ...fields }: SubjectFile = JSON.parse(readFileSync(path, 'utf8'));
      return { issue: { ...fields, number: parseInt(file), url: path }, events };
    });

export default definePlugin({
  name: 'json-files',
  handlers: makeSubjectHandlers({
    read: (_, { tracker, subject }) =>
      Effect.sync(() => {
        const found = readSubjects(tracker?.dir).find(({ issue }) => String(issue.number) === subject.id);
        if (!found) throw new Error(`no ${subject.id}.json in ${tracker?.dir}`);
        return { ...found.issue, events: found.events };
      }),
    find: ({ query = '' }, { tracker }) =>
      Effect.sync(() =>
        readSubjects(tracker?.dir)
          .map(({ issue }) => issue)
          .filter(({ title, body }) => title.includes(query) || body.includes(query))
      ),
    events: ({ cursor }, { tracker }) =>
      Effect.sync(() =>
        readSubjects(tracker?.dir)
          .flatMap(({ events }) => events)
          .filter(({ at }) => at > cursor)
      ),
    base: () => Effect.succeed('main'),
    tracker: (_, { tracker }) => Effect.succeed({ origin: tracker?.dir ?? '', local: true as const }),
  }),
});
