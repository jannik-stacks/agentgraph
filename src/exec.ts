import { Schema, type Redacted } from 'effect';
import { NonNegativeInt, PositiveInt } from './event.ts';

export const sandboxImage = 'agentgraph-sandbox:local';

export const dockerRunArgs = [
  'run',
  '--log-driver',
  'none',
  '--pull',
  'never',
  '--cap-drop=ALL',
  '--security-opt',
  'no-new-privileges=true',
];

export const Flag = Schema.optionalKey(Schema.Literal(true));

export const CommandLimits = Schema.Struct({
  memory: Schema.optionalKey(
    Schema.String.check(
      Schema.makeFilter(
        value => {
          const match = /^(\d+)([bkmg]?)$/i.exec(value);
          const bytes = match ? Number(match[1]) * 1024 ** 'bkmg'.indexOf((match[2] || 'b').toLowerCase()) : 0;
          return (bytes >= 6 * 1024 ** 2 && bytes <= 64 * 1024 ** 3) || 'expected a Docker size from 6m to 64g';
        },
        { representation: { id: 'docker-size', payload: { minimum: '6m', maximum: '64g' } } }
      )
    )
  ),
  cpus: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0.01, maximum: 64 }))),
});

const { TaggedError: makeErrorClass } = Schema;
export class SandboxError extends makeErrorClass<SandboxError>()('SandboxError', {
  reason: Schema.Literals(['timeout', 'infra', 'host']),
  detail: Schema.String,
}) {
  override get message() {
    return this.detail || this.reason;
  }
}

export const makeInfraError = (detail: string) => new SandboxError({ reason: 'infra', detail });

export type SandboxCommand = {
  limits?: typeof CommandLimits.Type;
  tools?: { url: string; host: string };
  cmd: string;
  args: string[];
  dir: string;
  graph?: string;
  home?: string;
  input?: string;
  output?: string;
  readonly?: boolean;
  env: Record<string, string>;
  secrets?: Record<string, Redacted.Redacted>;
  network: 'none' | 'proxy' | 'open';
  minutes: number;
};

export const ResourceUsage = Schema.optionalKey(Schema.Struct({ peak: Schema.Number, cpu: Schema.Number, oom: Flag }));

export const CommandCursor = Schema.Struct({ session: Schema.NonEmptyString, after: NonNegativeInt });
export const CommandFrame = Schema.Union([
  Schema.Struct({ type: Schema.Literal('line'), offset: PositiveInt, text: Schema.String }),
  Schema.Struct({ type: Schema.Literal('exit'), offset: PositiveInt, code: Schema.Int, used: ResourceUsage }),
]);

export type CommandExit = { code: number; output: string; used?: typeof ResourceUsage.Type };
