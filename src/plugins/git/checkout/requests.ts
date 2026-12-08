import { Struct } from 'effect';
import { Rpc } from 'effect/rpc';
import { OpenWorkspace, CloseWorkspace } from '../../../requests.ts';
import { Checkout } from '../../../types.ts';
import { OptionalText } from '../../../proposal.ts';
import { SandboxError } from '../../../exec.ts';

export const OpenCheckout = Rpc.make('git.workspace.open', {
  payload: {
    ...Struct.omit(OpenWorkspace.payloadSchema.fields, ['restore']),
    from: OptionalText,
    branch: OptionalText,
  },
  success: Checkout,
  error: SandboxError,
});
export const CloseCheckout = Rpc.make('git.workspace.close', {
  payload: Struct.omit(CloseWorkspace.payloadSchema.fields, ['lease']),
  error: SandboxError,
});
