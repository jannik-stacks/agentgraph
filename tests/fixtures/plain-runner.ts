import { execFile } from 'node:child_process';
import { Effect, Stream } from 'effect';
import { definePlugin } from '../../src/plugin.ts';
import type { SandboxCommand, SandboxError } from '../../src/exec.ts';

export const makePlainRunner = (record: (command: SandboxCommand) => void = () => {}) => definePlugin({
    name: 'process',
    runner: () =>
      Effect.succeed({
        open: () =>
          Effect.succeed({
            lines: command => {
              record(command);
              return Stream.unwrap(
                Effect.promise(
                  () =>
                    new Promise<Stream.Stream<string | { code: number }, SandboxError>>(resolve => {
                      execFile(
                        command.cmd,
                        command.args,
                        { cwd: command.dir, env: command.env, timeout: command.minutes * 60000 },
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
