import { Schema } from 'effect';
import { Move } from '../event.ts';
import { makePlugin, type Trigger } from '../plugin.ts';

const Names = Schema.mutable(Schema.Array(Schema.String));

export const IssueTrigger = Schema.NullOr(
  Schema.Struct({
    label: Schema.optionalKey(Schema.String),
    column: Schema.optionalKey(Schema.String),
    project: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\w.-]+\/\d+$/, { message: 'owner/number' }))),
    branches: Schema.optionalKey(Names),
  })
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

const Issues = IssueTrigger.check(
  Schema.makeFilter(t => t?.project === undefined || t.column !== undefined || 'project needs column')
);

export const defaults = () =>
  makePlugin({
    name: 'defaults',
    triggers: {
      issues: {
        settingsSchema: Issues,
        columns: t => (t?.column === undefined ? undefined : t.project === undefined ? [] : [t.project]),
        match: (m, t) =>
          ((m.kind === 'label' || m.kind === 'reopened') && t?.label !== undefined && m.label === t.label) ||
          (m.kind === 'column' &&
            t?.column !== undefined &&
            m.column?.name === t.column &&
            (t.project === undefined || t.project === m.column.project))
            ? { verb: 'start', input: {} }
            : m.kind === 'unlabel' && t?.label !== undefined && m.label === t.label
              ? {
                  verb: 'stop',
                  input: { why: `the ${t.label} label was removed` },
                }
              : undefined,
      },
      pull_request: { settingsSchema: IssueTrigger },
      issue_comment: { settingsSchema: IssueTrigger },
      comment: {
        settingsSchema: Move,
        move: (m, move) => (m.kind === 'comment' ? (move ?? (m.call && 'answer')) : undefined),
      },
      dispatch: { settingsSchema: Schema.Null },
      feedback: {
        settingsSchema: Schema.NullOr(Schema.Struct({ restarts: Schema.optionalKey(Schema.Boolean) })),
      },
      conflict: { settingsSchema: Schema.Null },
    },
  });
