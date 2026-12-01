import { Schema } from 'effect';
import { Move } from '../event.ts';
import { makePlugin, type Trigger } from '../plugin.ts';

const Names = Schema.mutable(Schema.Array(Schema.String));

const Project = Schema.String.check(Schema.isPattern(/^[\w.-]+\/\d+$/, { message: 'owner/number' }));
const Unboarded = {
  label: Schema.optionalKey(Schema.String),
  branches: Schema.optionalKey(Names),
};

export const IssueTrigger = Schema.NullOr(
  Schema.Struct({
    ...Unboarded,
    column: Schema.optionalKey(Schema.String),
    project: Schema.optionalKey(Project),
  })
);

const Issues = Schema.NullOr(
  Schema.Union([
    Schema.Struct({ ...Unboarded, column: Schema.optionalKey(Schema.String) }),
    Schema.Struct({ ...Unboarded, column: Schema.String, project: Project }),
  ])
);

const moveOn = (kind: string, usual: Move): Trigger<Move> => ({
  settingsSchema: Move,
  move: (m, move) => (m.kind === kind ? (move ?? usual) : undefined),
});

export const reviewTriggers = {
  approved: {
    settingsSchema: Move,
    move: (m, move) =>
      m.kind === 'approved'
        ? (move ?? 'pass')
        : m.label === 'approved' && m.kind === 'label' && !move
          ? 'pass'
          : undefined,
  } satisfies Trigger<Move>,
  changes_requested: moveOn('changes_requested', 'back'),
  merged: moveOn('merged', 'pass'),
};

export default makePlugin({
  name: 'defaults',
  triggers: {
    issues: {
      settingsSchema: Issues,
      columns: { when: 'column', from: 'project' },
      match: [
        {
          kinds: ['label', 'reopened'],
          equal: { label: 'label' },
          call: { verb: 'start', input: {} },
        },
        {
          kinds: ['column'],
          equal: { 'column.name': 'column' },
          within: { 'column.project': 'project' },
          call: { verb: 'start', input: {} },
        },
        {
          kinds: ['unlabel'],
          equal: { label: 'label' },
          call: {
            verb: 'stop',
            input: { why: 'the {label} label was removed' },
          },
        },
      ],
    },
    pull_request: { settingsSchema: IssueTrigger },
    dispatch: { settingsSchema: Schema.Null },
    feedback: {
      settingsSchema: Schema.NullOr(Schema.Struct({ restarts: Schema.optionalKey(Schema.Boolean) })),
    },
    conflict: { settingsSchema: Schema.Null },
  },
});
