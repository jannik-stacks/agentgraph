import { execFile } from 'node:child_process';
import { Effect, Redacted, Stream } from 'effect';
import { definePlugin } from '../../src/plugin.ts';
import type { SandboxCommand, SandboxError } from '../../src/exec.ts';

export const makePlainRunner = (record: (command: SandboxCommand) => void = () => {}) => definePlugin({
    name: 'process',
    runner: () =>
      Effect.succeed({
        open: () =>
          Effect.succeed({
            tools: () => Effect.succeed({ host: '127.0.0.1', subnet: '127.0.0.0/8' }),
            lines: command => {
              record(command);
              return Stream.unwrap(
                Effect.promise(
                  () =>
                    new Promise<Stream.Stream<string | { code: number }, SandboxError>>(resolve => {
                      execFile(
                        command.cmd,
                        command.args,
                        {
                          cwd: command.dir,
                          env: {
                            ...command.env,
                            ...Object.fromEntries(
                              Object.entries(command.secrets ?? {}).map(([key, value]) => [key, Redacted.value(value)])
                            ),
                          },
                          timeout: command.minutes * 60000,
                        },
                        (error, stdout, stderr) => {
                          const code =
                            error && 'code' in error && typeof error.code === 'number' ? error.code : error ? 1 : 0;
                          resolve(Stream.fromIterable([...`${stdout}${stderr}`.trimEnd().split('\n'), { code }]));
                        }
                      );
                    })
                )
              );
            },
          }),
      }),
  });
