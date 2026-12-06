import { Schema } from 'effect';
import { OptionalText } from './proposal.ts';
import type { Trace } from './record.ts';

export const Checkout = Schema.Struct({
  dir: Schema.String,
  base: Schema.mutableKey(Schema.String),
  head: Schema.mutableKey(OptionalText),
  published: Schema.mutableKey(OptionalText),
  git: Schema.Struct({ GIT_DIR: Schema.String, GIT_WORK_TREE: Schema.String, GIT_INDEX_FILE: OptionalText }),
  input: Schema.String,
  saved: OptionalText,
});
export type Checkout = typeof Checkout.Type & {
  ready?: boolean;
  env?: Extract<Trace, { env: unknown }>['env'];
  written?: () => Promise<number | undefined>;
  image?: { id: string; packages: Record<string, string> };
};
