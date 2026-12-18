import { Schema } from 'effect';
import { Move } from '../event.ts';
import { definePlugin } from '../plugin.ts';

export const IssueTrigger = Schema.NullOr(
  Schema.Struct({
    label: Schema.optionalKey(Schema.String),
    column: Schema.optionalKey(Schema.String),
    project: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\w.-]+\/\d+$/, { message: 'owner/number' }))),
  })
);

const moveTrigger = { at: ['on'] as const, schema: Move };

export const reviewTriggers = { approved: moveTrigger, changes_requested: moveTrigger, merged: moveTrigger };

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
  definePlugin({
    name: 'defaults',
    keys: {
      issues: { at: ['on'], schema: Issues },
      pull_request: { at: ['on'], schema: IssueTrigger },
      issue_comment: { at: ['on'], schema: IssueTrigger },
      comment: { at: ['on'], schema: Move },
      dispatch: { at: ['on'], schema: Schema.Null },
      conflict: { at: ['on'], schema: Schema.Null },
    },
  });
