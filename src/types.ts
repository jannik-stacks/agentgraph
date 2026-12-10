import { Schema } from 'effect';
import { OptionalText } from './proposal.ts';
import type { Trace } from './record.ts';

export const Workspace = Schema.Struct({ dir: Schema.String, input: Schema.String });

export const Checkout = Workspace.mapFields(fields => ({
  ...fields,
  base: Schema.mutableKey(Schema.String),
  head: Schema.mutableKey(OptionalText),
  published: Schema.mutableKey(OptionalText),
  git: Schema.Struct({ GIT_DIR: Schema.String, GIT_WORK_TREE: Schema.String, GIT_INDEX_FILE: OptionalText }),
  saved: OptionalText,
}));
export type Workspace = typeof Workspace.Type & {
  ready?: boolean;
  env?: Extract<Trace, { env: unknown }>['env'];
  written?: () => Promise<number | undefined>;
  image?: { id: string; packages: Record<string, string> };
};

export type Checkout = typeof Checkout.Type & Omit<Workspace, keyof typeof Workspace.Type>;
