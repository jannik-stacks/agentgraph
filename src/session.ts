import { Context, type Stream, type Scope } from 'effect';
import { type SessionEvent, type SessionSpec, type SessionStop } from './schemas.ts';
import type { Workspace } from './types.ts';

export class Session extends Context.Service<
  Session,
  {
    open: (
      spec: SessionSpec,
      work: Workspace,
      command?: string,
      id?: string
    ) => Stream.Stream<SessionEvent, SessionStop, Scope.Scope>;
  }
>()('agentgraph/Session') {}
