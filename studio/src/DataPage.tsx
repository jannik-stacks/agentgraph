import { scaleBand, scaleLinear } from 'd3-scale';
import { type CSSProperties, useEffect, useRef, useState } from 'react';
import type { Effect } from 'effect';
import { PageData, type PageView } from '../../src/page.ts';
import { usePluginData } from './plugins.ts';
import { runAction } from './state.ts';
import { accent, Button, Live, Muted, Tooltip } from './ui.tsx';

type Days = Extract<PageView, { view: 'days' }>;

const tones = {
  amber: 'text-amber-600 dark:text-amber-400',
  emerald: 'text-emerald-600 dark:text-emerald-400',
  rose: 'text-rose-600 dark:text-rose-400',
  violet: 'text-violet-600 dark:text-violet-400',
  zinc: 'text-zinc-400 dark:text-zinc-500',
};

const readTone = (days: Days, series: string) => {
  const tone = days.tones?.[series];
  return tone ? tones[tone] : accent.text;
};

const formatValue = (days: Days, value: number, compact = Math.abs(value) >= 10_000) =>
  value.toLocaleString(undefined, {
    ...(days.usd && { style: 'currency', currency: 'USD' }),
    ...(compact ? { notation: 'compact', maximumFractionDigits: 1 } : { maximumFractionDigits: days.usd ? 2 : 0 }),
  });

const readUnique = (rows: Days['rows'], key: 'day' | 'series') => [...new Set(rows.map(row => row[key]))];

const sumRows = (rows: Days['rows']) => rows.reduce((sum, row) => sum + row.value, 0);

const useEasedNumber = (target: number) => {
  const [shown, setShown] = useState(0);
  const current = useRef(0);
  useEffect(() => {
    const [origin, start] = [current.current, performance.now()];
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    let frame = requestAnimationFrame(function step(now) {
      const progress = reduced ? 1 : Math.min(1, (now - start) / 700);
      current.current = origin + (target - origin) * (1 - (1 - progress) ** 3);
      setShown(current.current);
      if (progress < 1) frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [target]);
  return shown;
};

const EasedValue = ({ days, value, className }: { days: Days; value: number; className: string }) => (
  <Tooltip tip={value.toLocaleString()}>
    <strong className={`font-semibold tabular-nums ${className}`}>{formatValue(days, useEasedNumber(value))}</strong>
  </Tooltip>
);

const SeriesTotal = ({ days, series, value }: { days: Days; series: string; value: number }) => (
  <li className="flex items-baseline gap-1.5">
    <span className={`size-2 self-center rounded-full bg-current ${readTone(days, series)}`} />
    <EasedValue days={days} value={value} className="text-lg" />
    <span className="text-zinc-500">{series}</span>
  </li>
);

const [chartWidth, left, top, bottom] = [600, 48, 8, 20];
const motion = 'duration-700 ease-out';

const DayChart = ({
  days,
  rows,
  kind,
  height,
}: {
  days: Days;
  rows: Days['rows'];
  kind: 'bar' | 'line';
  height: number;
}) => {
  if (!rows.length) return null;
  const dates = readUnique(rows, 'day');
  const series = readUnique(rows, 'series');
  const x = scaleBand().domain(dates).range([left, chartWidth]).padding(0.2);
  const y = scaleLinear()
    .domain([0, Math.max(...rows.map(row => row.value)) || 1])
    .nice(4)
    .range([height - bottom, top]);
  const group = scaleBand().domain(series).range([0, x.bandwidth()]).padding(0.15);
  const center = (day: string) => x(day)! + x.bandwidth() / 2;
  const every = Math.ceil(dates.length / 7);
  return (
    <svg viewBox={`0 0 ${chartWidth} ${height}`} className="w-full overflow-visible text-[10px]" aria-hidden>
      {y.ticks(4).map(tick => (
        <g key={tick} className="text-zinc-400 dark:text-zinc-500">
          <line
            x1={left}
            x2={chartWidth}
            y1={y(tick)}
            y2={y(tick)}
            className="stroke-zinc-100 dark:stroke-zinc-800/70"
          />
          <text x={left - 8} y={y(tick)} dy="0.32em" textAnchor="end" className="fill-current tabular-nums">
            {formatValue(days, tick, true)}
          </text>
        </g>
      ))}
      {dates.map((day, i) =>
        i % every === (dates.length - 1) % every ? (
          <text
            key={day}
            x={center(day)}
            y={height - 4}
            textAnchor="middle"
            className="fill-zinc-400 dark:fill-zinc-500"
          >
            {new Date(day).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })}
          </text>
        ) : null
      )}
      {series.map(name => {
        const own = rows.filter(row => row.series === name);
        const points = own.map(row => [center(row.day), y(row.value)]);
        const line = `M${points.join('L')}`;
        return (
          <g key={name} className={readTone(days, name)}>
            {kind === 'bar' ? (
              own.map(row => (
                <rect
                  key={row.day}
                  x={x(row.day)! + group(name)!}
                  y={top}
                  width={group.bandwidth()}
                  height={height - bottom - top}
                  style={{ '--bar': row.value / y.domain()[1]! } as CSSProperties}
                  className={`origin-bottom fill-current transition-[scale] [transform-box:fill-box] [scale:1_var(--bar)] starting:[scale:1_0] ${motion}`}
                />
              ))
            ) : (
              <>
                <path
                  d={`${line}L${points.at(-1)![0]},${y(0)}L${points[0]![0]},${y(0)}Z`}
                  className={`fill-current opacity-10 transition-[d,opacity] starting:opacity-0 ${motion}`}
                />
                <path
                  d={line}
                  pathLength={1}
                  className={`fill-none stroke-current stroke-2 transition-[d,stroke-dashoffset] [stroke-dasharray:1] [stroke-linejoin:round] starting:[stroke-dashoffset:1] ${motion}`}
                />
              </>
            )}
          </g>
        );
      })}
      <line x1={left} x2={chartWidth} y1={y(0)} y2={y(0)} className="stroke-zinc-300 dark:stroke-zinc-700" />
      {dates.map(day => (
        <rect
          key={day}
          x={x(day)! - (x.step() - x.bandwidth()) / 2}
          y={top}
          width={x.step()}
          height={height - bottom - top}
          className="fill-transparent transition-colors hover:fill-zinc-500/10"
        >
          <title>
            {[
              day,
              ...rows.filter(row => row.day === day).map(row => `${row.series} ${formatValue(days, row.value, false)}`),
            ].join('\n')}
          </title>
        </rect>
      ))}
    </svg>
  );
};

const readDayRows = (days: Days) => {
  const indexed = new Map<string, { rows: Array<Days['rows'][number]>; series: Map<string, string[]> }>();
  for (const row of days.rows) {
    let entry = indexed.get(row.day);
    if (!entry) {
      entry = { rows: [], series: new Map() };
      indexed.set(row.day, entry);
    }
    entry.rows.push(row);
    const values = entry.series.get(row.series) ?? [];
    values.push(String(row.value));
    entry.series.set(row.series, values);
  }
  const daily = [...indexed].map(([day, entry]) => ({
    day,
    series: days.total,
    value: sumRows(entry.rows),
  }));
  return { indexed, daily, series: readUnique(days.rows, 'series') };
};

const DayTable = ({
  days,
  indexed,
  daily,
  series,
}: {
  days: Days;
} & ReturnType<typeof readDayRows>) => (
  <table className="w-full text-xs tabular-nums">
    <caption className="sr-only">
      {days.title}, UTC days{days.usd ? ', USD' : ''}
    </caption>
    <thead className="text-zinc-500">
      <tr>
        <th scope="col" className="py-1 text-left font-medium">
          Day
        </th>
        {series.map(name => (
          <th key={name} scope="col" className="py-1 text-right font-medium">
            {name}
          </th>
        ))}
        {days.chart === 'counter' ? (
          <th scope="col" className="py-1 text-right font-medium">
            Daily total: {days.total}
          </th>
        ) : null}
      </tr>
    </thead>
    <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800/70">
      {[...indexed].map(([day, entry], index) => (
        <tr key={day}>
          <th scope="row" className="py-1 text-left font-normal">
            {day}
          </th>
          {series.map(name => (
            <td key={name} className="py-1 text-right">
              {entry.series.get(name)?.join(', ')}
            </td>
          ))}
          {days.chart === 'counter' ? <td className="py-1 text-right">{String(daily[index]!.value)}</td> : null}
        </tr>
      ))}
    </tbody>
  </table>
);

const DaysCard = ({ days }: { days: Days }) => {
  const { indexed, daily, series } = readDayRows(days);
  const totals = series.map(name => {
    const own = days.rows.filter(row => row.series === name);
    return { name, own, value: sumRows(own) };
  });
  return (
    <section className="agi-in min-w-0 space-y-3 rounded-lg border border-zinc-200 p-4 dark:border-zinc-800">
      <header>
        <h2 className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{days.title}</h2>
        <p className="text-xs text-zinc-400 dark:text-zinc-500">{days.note}</p>
      </header>
      {!days.rows.length ? <p className="text-xs text-zinc-500">No daily values.</p> : null}
      {days.chart === 'counter' ? (
        <>
          <EasedValue days={days} value={sumRows(days.rows)} className="block text-3xl" />
          <div className="flex h-1.5 gap-px overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
            {totals.map(({ name, value }) => (
              <div
                key={name}
                title={`${name} ${value.toLocaleString()}`}
                style={{ flexGrow: value }}
                className={`basis-0 bg-current transition-[flex-grow] ${motion} ${readTone(days, name)}`}
              />
            ))}
          </div>
        </>
      ) : null}
      {days.chart === 'line' ? null : (
        <ul className="flex flex-wrap gap-x-5 gap-y-1">
          {totals.map(({ name, value }) => (
            <SeriesTotal key={name} days={days} series={name} value={value} />
          ))}
        </ul>
      )}
      {days.chart === 'counter' ? <DayChart days={days} rows={daily} kind="bar" height={90} /> : null}
      {days.chart === 'bar' ? <DayChart days={days} rows={days.rows} kind="bar" height={180} /> : null}
      {days.chart === 'line'
        ? totals.map(({ name, own, value }) => (
            <div key={name} className="space-y-1">
              <ul>
                <SeriesTotal days={days} series={name} value={value} />
              </ul>
              <DayChart days={days} rows={own} kind="line" height={110} />
            </div>
          ))
        : null}
      {days.chart === 'table' ? <DayTable days={days} indexed={indexed} daily={daily} series={series} /> : null}
      {days.chart !== 'table' ? (
        <details className="text-xs">
          <summary className="cursor-pointer text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300">
            Daily values
          </summary>
          <div className="mt-2 max-h-80 overflow-auto">
            <DayTable days={days} indexed={indexed} daily={daily} series={series} />
          </div>
        </details>
      ) : null}
      {days.skipped?.count ? (
        <p role="status" className="text-xs text-amber-600 dark:text-amber-400">
          Skipped {days.skipped.count}: {days.skipped.why}.
        </p>
      ) : null}
    </section>
  );
};

const ActionButton = ({ view }: { view: Extract<PageView, { view: 'action' }> }) => {
  const [state, setState] = useState<{ busy?: true; failure?: string }>({});
  const run = () => {
    setState({ busy: true });
    void runAction(actions => (actions[view.action] as (input: unknown) => Effect.Effect<unknown>)(view.input)).then(
      () => setState({}),
      (e: Error) => setState({ failure: e.message })
    );
  };
  return (
    <div className="col-span-full flex items-center gap-2">
      <Button disabled={state.busy} onClick={run}>
        {view.text}
      </Button>
      {state.failure ? (
        <span role="status" className="text-xs text-amber-600 dark:text-amber-400">
          {state.failure}
        </span>
      ) : null}
    </div>
  );
};

const renderView = (view: PageView, index: number) =>
  view.view === 'days' ? (
    <DaysCard key={index} days={view} />
  ) : view.view === 'action' ? (
    <ActionButton key={index} view={view} />
  ) : view.tone === 'warn' ? (
    <p key={index} role="status" className="col-span-full text-xs text-amber-600 dark:text-amber-400">
      {view.text}
    </p>
  ) : (
    <div key={index} className="col-span-full">
      {view.tone === 'muted' ? <Muted>{view.text}</Muted> : <p>{view.text}</p>}
    </div>
  );

export const DataPage = ({ name, title }: { name: string; title: string }) => (
  <Live state={usePluginData(name, PageData)}>
    {value => (
      <main className="h-full space-y-6 overflow-auto p-6">
        <header>
          <h1 className="text-lg font-semibold">{title}</h1>
          <p className="text-xs text-zinc-500">
            Live snapshot, last read {new Date(value.at ?? Date.now()).toLocaleString()}. Days use UTC.
          </p>
        </header>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,28rem),1fr))] items-start gap-4">
          {value.views.map(renderView)}
        </div>
      </main>
    )}
  </Live>
);
