import { Effect } from 'effect';
import type { Rpc } from 'effect/rpc';
import { isSameSubject, makeSubject, readIssueNumber, type Subject } from '../../event.ts';
import { TrackerError } from '../../subjects.ts';
import { findRunPull, isRunDone } from '../../workflow.ts';
import { isCommand, isParked } from '../../verbs.ts';
import type { PlaceCall } from './requests.ts';

export const pickCallOwner = (
  { call, runs, on, router, branches = {}, listing }: Rpc.Payload<typeof PlaceCall>,
  host: { subject: Subject }
) => {
  const place = (call.on ?? call.issue)!;
  const isOn = (r: (typeof runs)[number], n: number) => isSameSubject(r, { subject: makeSubject(host.subject, n) });
  const template = (workflow: string) => on[workflow] && { ...(branches[workflow] && { branch: branches[workflow] }) };
  const owner = runs.find(r => !isOn(r, place) && findRunPull(template(r.workflow), r, [...listing])?.number === place);
  const owned = owner ? readIssueNumber(owner.subject) : place;
  if (call.on !== undefined && (call.issue ?? owned) !== owned)
    return Effect.fail(new TrackerError({ message: `${call.verb} on #${place} belongs to #${owned}` }));
  const takesComments = (r: (typeof runs)[number]) =>
    call.source.origin === 'run' || isParked(r) || !router || !!on[r.workflow]?.issue_comment;
  const run = isCommand(call)
    ? undefined
    : runs.find(r => isOn(r, owned) && !isRunDone(r) && r.id !== call.source.actor && takesComments(r));
  return Effect.succeed({ issue: owned, ...(place !== owned && { on: place }), ...(run && { run: run.id }) });
};
