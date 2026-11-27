import { Schema } from 'effect';
import { type Event, Move } from '../event.ts';
import { makePlugin } from '../plugin.ts';
import { moveKinds } from '../workflow.ts';

const Names = Schema.mutable(Schema.Array(Schema.String));

export const IssueTrigger = Schema.NullOr(
  Schema.Struct({
    label: Schema.optionalKey(Schema.String),
    column: Schema.optionalKey(Schema.String),
    project: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\w.-]+\/\d+$/, { message: 'owner/number' }))),
    branches: Schema.optionalKey(Names),
  })
);

const Issues = IssueTrigger.check(
  Schema.makeFilter(t => t?.project === undefined || t.column !== undefined || 'project needs column')
);

const makeReaction = (m: Event) =>
  m.kind === 'label' || m.kind === 'column' || (m.kind === 'comment' && m.comment?.id)
    ? {
        kind: 'react' as const,
        ...(m.comment && {
          comment: m.comment.id,
          ...(m.comment.path !== undefined && { review: true }),
        }),
      }
    : undefined;

export const defaults = makePlugin({
  name: 'defaults',
  on: {
    delivery: async ({ events }, { write }) => {
      const reactions = [];
      for (const m of events) {
        const react = makeReaction(m);
        if (!react || !(await write(m.issue, react)).ok) continue;
        const { kind: _kind, ...target } = react;
        reactions.push({ issue: m.issue, ...target });
      }
      return reactions.length ? { meta: { reactions } } : undefined;
    },
  },
  triggers: {
    issues: {
      settingsSchema: Issues,
      columns: t => (t?.column === undefined ? undefined : t.project === undefined ? [] : [t.project]),
      match: (m, t) =>
        (m.kind === 'label' && t?.label !== undefined && m.label === t.label) ||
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
    dispatch: { settingsSchema: Schema.Null },
    feedback: {
      settingsSchema: Schema.NullOr(Schema.Struct({ restarts: Schema.optionalKey(Schema.Boolean) })),
    },
    conflict: { settingsSchema: Schema.Null },
    ...Object.fromEntries(moveKinds.map(kind => [kind, { settingsSchema: Move }])),
  },
});
