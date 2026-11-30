import { Schema } from 'effect';
import { makePlugin } from '@jannik-stacks/agi/plugins';

export default makePlugin({
  name: 'keyed',
  triggers: { ready: { settingsSchema: Schema.NullOr(Schema.Struct({ label: Schema.String })) } },
});
