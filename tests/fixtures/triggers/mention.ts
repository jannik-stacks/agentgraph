import { Effect, Schema } from 'effect';
import { makePlugin } from '@jannik-stacks/agi/plugins';

const settings = Schema.Struct({
  words: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});

export const mention = () =>
  makePlugin<typeof settings.Type>({
    name: 'mention',
    settingsSchema: settings,
    on: {
      event: ({ event }, { settings }) => {
        if (event.kind !== 'comment' || event.call) return undefined;
        const mark = new RegExp(`(?<![\\w./-])(?:${settings.words.map(RegExp.escape).join('|')})(?![\\w/-])`, 'i');
        const lines = (event.comment?.body ?? '').split('\n').filter(l => !/^\s*>/.test(l));
        return lines.some(l => mark.test(l)) ? 'answer' : 'none';
      },
    },
  });

export default mention;
