import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { definePlugin, RunCommand } from '@jannik-stacks/agi/plugins';

export default definePlugin({
  name: 'process',
  handles: [RunCommand],
  hooks: {
    async *'command.run'({ argv: [cmd, ...args], workspace, env, timeoutMs }, { signal }) {
      const child = spawn(cmd, args, {
        cwd: workspace.work,
        env: { PATH: process.env.PATH, ...env },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const merged = new PassThrough();
      child.stdout.pipe(merged, { end: false });
      child.stderr.pipe(merged, { end: false });
      const closed = new Promise<number>(done =>
        child.once('close', code => {
          merged.end();
          done(code ?? 137);
        })
      );
      const stop = () => {
        try {
          process.kill(-child.pid!, 'SIGKILL');
        } catch {}
      };
      signal.addEventListener('abort', stop, { once: true });
      const timer = setTimeout(stop, timeoutMs);
      let offset = 0;
      try {
        for await (const text of createInterface({ input: merged })) {
          if (signal.aborted) return;
          yield { type: 'line' as const, offset: ++offset, text };
        }
        if (!signal.aborted) yield { type: 'exit' as const, offset: ++offset, code: await closed };
      } finally {
        clearTimeout(timer);
        stop();
        await closed;
      }
    },
  },
});
