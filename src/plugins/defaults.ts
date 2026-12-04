import { Schema } from 'effect';
import { Move } from '../event.ts';
import { makePlugin, type Trigger } from '../plugin.ts';

export const IssueTrigger = Schema.NullOr(
  Schema.Struct({
    label: Schema.optionalKey(Schema.String),
    column: Schema.optionalKey(Schema.String),
    project: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\w.-]+\/\d+$/, { message: 'owner/number' }))),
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

export const findTriggerProjects = (on: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {}) => {
  const named = Object.values(on).flatMap(keys =>
    Schema.is(IssueTrigger)(keys.issues) && keys.issues?.column !== undefined ? [keys.issues.project] : []
  );
  return named.length ? named.filter(project => project !== undefined) : undefined;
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
        match: (m, t) =>
          ((m.kind === 'label' || m.kind === 'reopened') && t?.label !== undefined && m.label === t.label) ||
          (m.kind === 'field' &&
            t?.column !== undefined &&
            m.field?.field === 'Status' &&
            m.field.value === t.column &&
            (t.project === undefined || t.project === m.field.project))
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
      feedback: { settingsSchema: Schema.Null },
      conflict: { settingsSchema: Schema.Null },
    },
  });
