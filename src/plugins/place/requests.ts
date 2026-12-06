import { Effect, Schema, Struct } from 'effect';
import { Rpc } from 'effect/rpc';
import { Issue, isRunOn, PositiveInt, readIssueNumber, VerbCall } from '../../event.ts';
import { findRunPull, isRunDone } from '../../workflow.ts';
import { isCommand, isParked } from '../../verbs.ts';
import { OptionalText } from '../../proposal.ts';
import { engine } from '../../requests.ts';
import { TrackerError } from '../../subjects.ts';
import { Runs } from '../subjects/requests.ts';

export const PlaceCall = Rpc.make('call.place', {
  payload: {
    call: VerbCall,
    runs: Runs,
    ...Struct.pick(engine.readInstances.successSchema.value.fields, ['on', 'router', 'branches']),
    listing: Schema.Array(Issue),
  },
  success: Schema.Struct({ issue: PositiveInt, on: Schema.optionalKey(PositiveInt), run: OptionalText }),
  error: TrackerError,
});

export const pickCallOwner = ({ call, runs, on, router, branches = {}, listing }: Rpc.Payload<typeof PlaceCall>) => {
  const place = call.on ?? call.issue;
  const named = runs.find(r => r.id === call.run);
  const template = (workflow: string) => on[workflow] && { ...(branches[workflow] && { branch: branches[workflow] }) };
  const owner =
    named ?? runs.find(r => !isRunOn(r, place) && findRunPull(template(r.workflow), r, [...listing])?.number === place);
  const owned = owner ? readIssueNumber(owner.subject) : place!;
  if (call.on !== undefined && (call.issue ?? owned) !== owned)
    return Effect.fail(new TrackerError({ message: `${call.verb} on #${place} belongs to #${owned}` }));
  const takesComments = (r: (typeof runs)[number]) =>
    call.source.origin === 'run' || isParked(r) || !router || !!on[r.workflow]?.issue_comment;
  const run =
    named || isCommand(call)
      ? undefined
      : runs.find(r => isRunOn(r, owned) && !isRunDone(r) && r.id !== call.source.actor && takesComments(r));
  return Effect.succeed({
    issue: owned,
    ...(place !== owned && place !== undefined && { on: place }),
    ...(run && { run: run.id }),
  });
};
