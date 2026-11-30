import { appendFile } from 'node:fs/promises';
import { makePlugin } from '@jannik-stacks/agi/plugins';
import { Schema } from 'effect';

const Settings = Schema.Struct({ file: Schema.optionalKey(Schema.String), url: Schema.optionalKey(Schema.String) });

const send = async ({ file, url }: typeof Settings.Type, line: string) => {
  if (file) await appendFile(file, `${line}\n`);
  if (url) await fetch(url, { method: 'POST', body: JSON.stringify({ text: line }), signal: AbortSignal.timeout(5000) });
};

export default makePlugin({
  name: 'notify',
  settingsSchema: Settings,
  on: {
    status: ({ run, to }, { settings }) => send(settings, `${run} ${to}`),
  },
});
