import { Effect, Stream } from 'effect';
import type { Rpc } from 'effect/rpc';
import { useEffect, useRef, useState } from 'react';
import type { ReadOutput } from '../../../src/actions.ts';
import { runAction } from '../state.ts';

export const CommandOutput = ({
  id,
  session,
  instance,
}: Omit<typeof ReadOutput.payloadSchema.Type, 'after'> & { instance: string | undefined }) => {
  const [frames, setFrames] = useState<Rpc.SuccessChunk<typeof ReadOutput>[]>([]);
  const [failure, setFailure] = useState<string>();
  const [attempt, retry] = useState(0);
  const cursor = useRef(0);
  const done = useRef(false);
  useEffect(() => {
    const online = () => {
      if (!done.current) retry(value => value + 1);
    };
    addEventListener('online', online);
    return () => removeEventListener('online', online);
  }, []);
  useEffect(() => {
    if (done.current) return;
    const controller = new AbortController();
    setFailure(undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    void runAction(
      actions =>
        Stream.runForEach(actions.output({ id, session, after: cursor.current }), frame =>
          Effect.gen(function* () {
            if (frame.offset <= cursor.current) return;
            if (frame.offset !== cursor.current + 1) return yield* Effect.fail(new Error('Command output has a gap.'));
            cursor.current = frame.offset;
            done.current = frame.type === 'exit';
            setFrames(previous => [...previous, frame]);
          })
        ),
      undefined,
      instance,
      controller.signal
    ).then(
      () => {
        if (!done.current && !controller.signal.aborted) setFailure('Command output is no longer available.');
      },
      (error: Error) => {
        if (controller.signal.aborted) return;
        setFailure(error.message || 'Command output unavailable.');
        if (cursor.current === 0 && attempt < 3) timer = setTimeout(() => retry(value => value + 1), 1000);
      }
    );
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [id, session, instance, attempt]);
  const terminal = frames.at(-1);
  return (
    <section aria-label="Command output">
      <pre className="max-h-96 overflow-auto text-[11px] whitespace-pre-wrap" role="log" aria-live="off">
        {frames.flatMap(frame => (frame.type === 'line' ? [frame.text] : [])).join('\n')}
      </pre>
      <p className="text-xs text-zinc-500">
        {terminal?.type === 'exit' ? `Exit ${terminal.code}` : `After frame ${cursor.current}`}
      </p>
      {failure && (
        <p role="status" className="text-xs text-zinc-500">
          {failure}{' '}
          <button type="button" className="underline" onClick={() => retry(value => value + 1)}>
            Reconnect
          </button>
        </p>
      )}
    </section>
  );
};
