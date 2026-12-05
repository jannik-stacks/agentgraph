import { Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { Issue } from '../../event.ts';
import { Checkout } from '../../types.ts';
import { SandboxError } from '../../exec.ts';

const Text = Schema.optional(Schema.String);
const error = SandboxError;

export const readBranches = Rpc.make('git.readBranches', { success: Schema.Array(Schema.String), error });
export const readHead = Rpc.make('git.readHead', { payload: { ref: Schema.String }, success: Schema.String, error });
export const removeBranch = Rpc.make('git.removeBranch', {
  payload: { branch: Schema.String, base: Text, head: Text },
  error,
});
export const removeIdleBranches = Rpc.make('git.removeIdleBranches', {
  payload: { data: Schema.String, branches: Schema.Record(Schema.String, Schema.String), fetched: Schema.Array(Issue) },
  error,
});
export const writeGraph = Rpc.make('git.writeGraph', {
  payload: { dir: Schema.String },
  success: Schema.String,
  error,
});
export const saveWorkspace = Rpc.make('git.saveWorkspace', {
  payload: { run: Schema.String, work: Checkout, tree: Text },
  error,
});
export const readSnapshot = Rpc.make('git.readSnapshot', {
  payload: { work: Checkout, at: Text },
  success: Schema.String,
  error,
});
export const restoreWorkspace = Rpc.make('git.restoreWorkspace', {
  payload: { work: Checkout, to: Schema.String },
  error,
});
export const moveWorkspace = Rpc.make('git.moveWorkspace', {
  payload: { work: Checkout, onto: Schema.String, head: Text, since: Text },
  success: Schema.Struct({ from: Schema.String, files: Schema.Array(Schema.String), same: Schema.Boolean }),
  error,
});
export const readDiff = Rpc.make('git.readDiff', {
  payload: { work: Checkout, from: Schema.String, to: Text, names: Schema.optional(Schema.Boolean) },
  success: Schema.String,
  error,
});
export const readLog = Rpc.make('git.readLog', {
  payload: { work: Checkout, from: Schema.String, to: Schema.String },
  success: Schema.String,
  error,
});
export const readSavedWork = Rpc.make('git.readSavedWork', {
  payload: { work: Checkout },
  success: Schema.UndefinedOr(Schema.Struct({ from: Schema.String, head: Schema.String })),
  error,
});
