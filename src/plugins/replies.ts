import { Schema } from 'effect';
import { type Event, formatEventKey, type ReplyPlace } from '../event.ts';
import { getSha } from '../hash.ts';
import { parseJson, readFileUnder, writeFileUnder } from '../read.ts';

const ReplyTarget = Schema.Struct({ under: Schema.String });
export type Replies = {
  readonly replyTo?: readonly (typeof ReplyPlace.Type & Partial<typeof ReplyTarget.Type>)[];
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
  if (c && under !== undefined) await writeFileUnder(dir, getPath(issue, c.id), JSON.stringify({ under }));
};

export const readReplyTarget = async (dir: string, issue: number, id?: string) => {
  const text = id === undefined ? undefined : await readFileUnder(dir, getPath(issue, id));
  return text === undefined ? undefined : parseJson(ReplyTarget, text, 'reply target');
};

export const findAnswered = ({ replyTo = [] }: Replies, key?: string) =>
  replyTo.find(s => (key === undefined ? replyTo.length === 1 : formatEventKey(s.issue, s) === key));
