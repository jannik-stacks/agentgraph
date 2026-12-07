import { Proposal } from '../proposal.ts';
import {
  TrackerError,
  FindSubjects,
  ReadBase,
  ReadCheckoutToken,
  ReadContext,
  ReadSubject,
  ReadTracker,
  SaySubject,
  SettleSubject,
  SubjectClose,
  WriteSubject,
} from '../../subjects.ts';
import { PullExport, PullMerge, PullRead, PullReview } from '../pulls.ts';
import { ReadStatus, SetHeader, SetStatus } from '../status.ts';
import { ReadEvents } from '../requests.ts';
import { PlaceCall } from '../place/requests.ts';
import { PickStart } from '../start/requests.ts';
import { Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { Applied } from '../../event.ts';
import { ReadSubjectView } from './requests.ts';

export const ReadTrackerNotes = Rpc.make('tracker.notes', {
  success: Schema.Array(Schema.String),
  error: TrackerError,
});

export const FindWrite = Rpc.make('subject.findWrite', {
  payload: { proposal: Proposal },
  success: Schema.UndefinedOr(Applied),
  error: TrackerError,
});

export const scoped = {
  read: ReadSubject,
  context: ReadContext,
  write: WriteSubject,
  settle: SettleSubject,
  say: SaySubject,
  setStatus: SetStatus,
  setHeader: SetHeader,
  status: ReadStatus,
  view: ReadSubjectView,
  reviewPull: PullReview,
  mergePull: PullMerge,
  exportPull: PullExport,
  close: SubjectClose,
  base: ReadBase,
  place: PlaceCall,
  start: PickStart,
};
export const open = {
  find: FindSubjects,
  events: ReadEvents,
  token: ReadCheckoutToken,
  tracker: ReadTracker,
  notes: ReadTrackerNotes,
};

export const trackerTags = new Set<string>(
  [...Object.values(scoped), ...Object.values(open), FindWrite, PullRead].map(request => request._tag)
);
