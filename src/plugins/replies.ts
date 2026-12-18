import { rm } from 'node:fs/promises';
import { Schema } from 'effect';
import { formatEventKey, type ReplyPlace } from '../event.ts';
import { type Event } from './events.ts';
import { getSha } from '../hash.ts';
import { findPathUnder, parseJson, readFileUnder, writeFileUnder } from '../read.ts';

const ReplyTarget = Schema.Struct({ under: Schema.optionalKey(Schema.String) });
export type Replies = {
  readonly replyTo?: readonly (typeof ReplyPlace.Type & { under?: (typeof ReplyTarget.Type)['under'] | null })[];
};

const getPath = (issue: number, id: string) => `replies/${getSha(JSON.stringify([issue, id]))}.json`;

export const writeReplyTarget = async (
  dir: string,
  {
    issue,
    comment: c,
  }: Pick<Event, 'issue'> & { comment?: Pick<NonNullable<Event['comment']>, 'id' | 'path' | 'under'> }
) => {
  const under = c?.path === undefined ? c?.under : (c.under ?? c.id);
  if (c) await writeFileUnder(dir, getPath(issue, c.id), JSON.stringify({ under }));
};

export const readReplyTarget = async (dir: string, issue: number, id?: string) => {
  if (id === undefined) return {};
  const text = await readFileUnder(dir, getPath(issue, id));
  return text === undefined ? { under: null } : parseJson(ReplyTarget, text, 'reply target');
};

export const findAnswered = ({ replyTo = [] }: Replies, key?: string) =>
  replyTo.find(s => (key === undefined ? replyTo.length === 1 : formatEventKey(s.issue, s.id) === key));

export const removeReplyTarget = async (dir: string, issue: number, id: string) =>
  rm(await findPathUnder(dir, getPath(issue, id)), { force: true });
