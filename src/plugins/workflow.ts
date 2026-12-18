import { Schema } from 'effect';
import { definePlugin } from '../define.ts';
import { Refused } from '../requests.ts';
import { takeRunDrafts, makeDraftTool } from './drafts.ts';

const Text = Schema.NonEmptyString;

export default definePlugin({
  name: 'workflow',
  tools: {
    ask: makeDraftTool(
      'Ask a person. question is for the maintainer, about the change: a decision only they can make. runner says what in the sandbox, checkout, network or tools blocks you.',
      Schema.Struct({ question: Schema.optionalKey(Text), runner: Schema.optionalKey(Text) }),
      ({ question, runner }) => {
        if (question !== undefined && runner === undefined) return { kind: 'ask' as const, question };
        if (runner !== undefined && question === undefined) return { kind: 'ask' as const, runner };
        throw new Refused({ reason: 'ask: set one of question and runner' });
      }
    ),
    back: makeDraftTool(
      'Send the run back to the step this step returns to, with why.',
      Schema.Struct({ why: Text }),
      input => ({ kind: 'back' as const, ...input })
    ),
    start: makeDraftTool(
      'Start an agentgraph workflow on an issue, optionally at a step. To run a command, use your shell tool instead.',
      Schema.Struct({ workflow: Text, issue: Schema.Int, step: Schema.optionalKey(Text) }),
      input => ({ kind: 'run' as const, ...input })
    ),
    tell: makeDraftTool(
      'Tell the live run on an issue something: verb answer with input text, as if a maintainer said it; stop with why; cancel; restart with an optional step.',
      Schema.Struct({
        issue: Schema.Int,
        verb: Text,
        workflow: Schema.optionalKey(Text),
        input: Schema.Record(Schema.String, Schema.String),
      }),
      input => ({ kind: 'tell' as const, ...input })
    ),
  },
  hooks: { 'drafts.freeze': takeRunDrafts },
});
