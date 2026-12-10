import { useAtom, useAtomValue } from 'jotai';
import { atomWithStorage } from 'jotai/utils';
import { useEffect, useMemo, useRef } from 'react';
import { dataParam, makeQueryParamAtom, runAtom } from '../state.ts';
import { NotFound } from '../NotFound.tsx';
import { Live } from '../ui.tsx';
import { Rows, runRow } from './rows.tsx';
import type { OpenedRun as OpenedRunData } from '../../../src/actions.ts';
import { findLineAt } from './trace.ts';

const atParam = makeQueryParamAtom('at');
const expandAtom = atomWithStorage('agentgraph.expandSessions', true, undefined, { getOnInit: true });

export const RunPage = ({ id }: { id: string }) => {
  const data = useAtomValue(dataParam);
  return (
    <Live state={useAtomValue(runAtom(id, data))}>
      {r => (r ? <OpenedRun r={r} /> : <NotFound why={`No run ${id} in this data dir.`} />)}
    </Live>
  );
};

const OpenedRun = ({ r }: { r: OpenedRunData }) => {
  const [expand, setExpand] = useAtom(expandAtom);
  const at = useAtomValue(atParam);
  const target = useMemo(() => findLineAt(r.trace ?? [], at), [r, at]);
  const end = useRef<HTMLDivElement>(null);
  const following = expand && r.run.status === 'running' && !target;
  useEffect(() => {
    if (!target) return;
    document.querySelector('[data-target]')?.scrollIntoView({ block: 'center' });
  }, [at, !!target]);
  useEffect(() => {
    if (!following) return;
    for (const box of document.querySelectorAll('[data-scroll]')) box.scrollTop = box.scrollHeight;
    end.current?.scrollIntoView({ block: 'end' });
  }, [following, r]);
  return (
    <>
      <label className="flex w-fit items-center gap-1.5 text-xs text-zinc-500">
        <input type="checkbox" checked={expand} onChange={e => setExpand(e.target.checked)} />
        Open every session{r.run.status === 'running' && ' and follow the newest events'}
      </label>
      {r.run.metadata && (
        <dl className="space-y-1 text-sm">
          {Object.entries(r.run.metadata).flatMap(([owner, entries]) =>
            Object.entries(entries).map(([key, entry]) => (
              <div key={`${owner}/${key}`} className="flex gap-2">
                <dt className="text-zinc-500">{entry.label}</dt>
                <dd>
                  {entry.url ? (
                    <a className="text-sky-600 underline" href={entry.url} target="_blank" rel="noreferrer">
                      {entry.value}
                    </a>
                  ) : (
                    entry.value
                  )}
                </dd>
              </div>
            ))
          )}
        </dl>
      )}
      <Rows rows={[runRow(r, true, expand, target)]} />
      <div ref={end} />
    </>
  );
};
