import { appendFile } from 'node:fs/promises';
import { definePlugin, readChangedStatus } from '@jannik-stacks/agi/plugins';
import { Schema } from 'effect';

const Settings = Schema.Struct({ file: Schema.optionalKey(Schema.String), url: Schema.optionalKey(Schema.String) });

const send = async ({ file, url }: typeof Settings.Type, line: string) => {
  if (file) await appendFile(file, `${line}\n`);
  if (!url) return;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: line }),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
};

export default definePlugin({
  name: 'notify',
  keys: { notify: Settings },
  hooks: {
    'status.changed': async ({ run }, context) => {
      const to = await readChangedStatus(run, context);
      if (to) await send(context.keys.notify, `${run.id} ${to}`);
    },
  },
});
