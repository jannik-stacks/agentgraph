import { Schema } from 'effect';
import { issueStatuses } from '../event.ts';
import { makePlugin } from '../plugin.ts';

const settings = Schema.Struct({
  project: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[^/]+\/\d+$/))),
  fields: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Record(Schema.Literals(issueStatuses), Schema.optionalKey(Schema.String)))
  ),
});

export const board = () =>
  makePlugin<typeof settings.Type>({
    name: 'board',
    settingsSchema: settings,
    on: {
      status: async (change, { settings: { project, fields = {} }, write }) => {
        if (project === undefined) return;
        for (const [field, values] of Object.entries(fields)) {
          const applied = await write(change.issue, {
            kind: 'field',
            project,
            field,
            value: values[change.to] ?? null,
          });
          if (!applied.ok) throw new Error(`the board plugin could not write ${field}: ${applied.reason}`);
        }
      },
    },
  });

export default board;
