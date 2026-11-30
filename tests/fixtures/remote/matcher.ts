import { Schema } from 'effect';
import { makePlugin } from '@jannik-stacks/agi/plugins';

export default makePlugin({
  name: 'matcher',
  triggers: { ready: { settingsSchema: Schema.Null, match: () => undefined } },
});
