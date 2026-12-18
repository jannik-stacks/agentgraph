import { Schema } from 'effect';
import { Rpc } from 'effect/rpc';

export const Advance = Rpc.make('clock.advance', { payload: { minutes: Schema.Finite } });
