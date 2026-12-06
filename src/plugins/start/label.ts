import { Effect, Record, Schema } from 'effect';
import type { Rpc } from 'effect/rpc';
import type { Event } from '../../event.ts';
import { IssueTrigger } from '../defaults.ts';
import type { PickStart } from './requests.ts';

export const findTrustedLabel = (events: readonly Event[], label: string) => {
  const last = events.filter(m => (m.kind === 'label' || m.kind === 'unlabel') && m.label === label).at(-1);
  return last?.kind === 'label' && last.trusted ? last : undefined;
};

const isLabelled = (events: readonly Event[], { issues }: { issues?: unknown }) =>
  Schema.is(IssueTrigger)(issues) && !!issues?.label && !!findTrustedLabel(events, issues.label);

export const pickStart = ({ events, on }: Rpc.Payload<typeof PickStart>) => {
  const triggers = Record.toEntries(on);
  const [workflow] = triggers.find(([, o]) => isLabelled(events, o)) ?? triggers.find(([, o]) => o.issue_comment) ?? [];
  return Effect.succeed(workflow === undefined ? {} : { workflow });
};
