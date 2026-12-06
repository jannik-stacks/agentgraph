import { Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { Checkout } from '../../types.ts';
import { SandboxError } from '../../exec.ts';

const error = SandboxError;

export const readPublished = Rpc.make('git.readPublished', {
  payload: { work: Checkout },
  success: Schema.UndefinedOr(Schema.Struct({ tree: Schema.String, sha: Schema.String })),
  error,
});
export const writePushTree = Rpc.make('git.writePushTree', {
  payload: { work: Checkout, from: Schema.String },
  success: Schema.Struct({ from: Schema.String, tree: Schema.String, held: Schema.Array(Schema.String) }),
  error,
});
export const readChanges = Rpc.make('git.readChanges', {
  payload: { work: Checkout, from: Schema.String, to: Schema.String },
  success: Schema.Struct({
    changes: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        mode: Schema.String,
        sha: Schema.NullOr(Schema.String),
        content: Schema.optionalKey(Schema.String),
      })
    ),
    problems: Schema.Array(Schema.String),
  }),
  error,
});
export const writePublished = Rpc.make('git.writePublished', {
  payload: { work: Checkout, tree: Schema.String, head: Schema.String },
  success: Schema.String,
  error,
});
export const readCommits = Rpc.make('git.readCommits', {
  payload: { work: Checkout, from: Schema.String, to: Schema.String },
  success: Schema.Struct({
    merges: Schema.Boolean,
    commits: Schema.Array(Schema.Struct({ sha: Schema.String, message: Schema.String })),
  }),
  error,
});
export const mergeTree = Rpc.make('git.mergeTree', {
  payload: { work: Checkout, onto: Schema.String, head: Schema.String, base: Schema.optional(Schema.String) },
  success: Schema.Struct({ to: Schema.String, files: Schema.Array(Schema.String) }),
  error,
});
export const writeRebasedTree = Rpc.make('git.writeRebasedTree', {
  payload: { work: Checkout, tree: Schema.String },
  error,
});
