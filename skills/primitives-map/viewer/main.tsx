import { Background, Controls, ReactFlow, useEdgesState, useNodesState, type Edge, type Node } from '@xyflow/react';
import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceRadial,
  forceSimulation,
  forceY,
  type SimulationNodeDatum,
} from 'd3-force';
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import data from './primitives.json';

type P = (typeof data.primitives)[number];
const byName = new Map(data.primitives.map(p => [p.name, p]));
const labels = [...new Set(data.primitives.flatMap(p => p.labels))].toSorted();
const topOf = (n: string): string =>
  byName.get(n)?.under && byName.has(byName.get(n)!.under!) ? topOf(byName.get(n)!.under!) : n;
const rolled = new Map<string, number>();
for (const l of data.links)
  if (l.kind === 'imports' && topOf(l.from) !== topOf(l.to))
    rolled.set(`${topOf(l.from)}\0${topOf(l.to)}`, (rolled.get(`${topOf(l.from)}\0${topOf(l.to)}`) ?? 0) + l.count);
const fanIn = new Map(data.primitives.map(p => [p.name, data.links.filter(l => l.to === p.name).length]));

const DEFAULTS = { imports: 0.3, relies: 0.1, parent: 0.3, push: 300, size: 2, busy: 0.5, levels: 0.1 };
type V = typeof DEFAULTS;
const SLIDERS: [keyof V, string, number, number, number][] = [
  ['imports', 'pull along imports', 0, 1, 0.05],
  ['relies', 'pull along relies on', 0, 1, 0.05],
  ['parent', 'stay near parent', 0, 1, 0.05],
  ['push', 'push apart', 0, 1000, 10],
  ['size', 'size by lines', 0, 4, 0.1],
  ['busy', 'busy ones to the middle', 0, 2, 0.05],
  ['levels', 'levels top to bottom', 0, 1, 0.05],
];
const load = (): V => {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem('primitives-forces') ?? '{}') };
  } catch {
    return DEFAULTS;
  }
};

type S = SimulationNodeDatum & { p: P; w: number; h: number };
const sn: S[] = data.primitives.map(p => ({ p, w: 220, h: 64 }));
const byId = new Map(sn.map(s => [s.p.name, s]));
const sim = forceSimulation(sn).stop();

function configure(v: V) {
  for (const s of sn) {
    const k = Math.sqrt(s.p.lines);
    s.w = 110 + v.size * k * 2;
    s.h = 40 + (v.size * k) / 2;
  }
  const weight: Record<string, number> = { under: v.parent, imports: v.imports, relies: v.relies };
  const links = [
    ...sn
      .filter(s => s.p.under && byId.has(s.p.under))
      .map(s => ({ source: byId.get(s.p.under!)!, target: s, kind: 'under', count: 5 })),
    ...data.links.map(l => ({ source: byId.get(l.from)!, target: byId.get(l.to)!, kind: l.kind, count: l.count })),
  ];
  sim
    .force(
      'link',
      forceLink<S, (typeof links)[number]>(links)
        .distance(160)
        .strength(l => (weight[l.kind] * Math.min(l.count, 5)) / 5)
    )
    .force(
      'charge',
      forceManyBody<S>().strength(s => -v.push * (1 + (v.size * Math.sqrt(s.p.lines)) / 20))
    )
    .force(
      'collide',
      forceCollide<S>(s => s.w / 2)
    )
    .force(
      'middle',
      forceRadial<S>(0, 0).strength(s => Math.min(1, (v.busy * fanIn.get(s.p.name)!) / 50))
    )
    .force('levels', forceY<S>(s => s.p.level * 160).strength(v.levels));
}

let topOnly = false;
const make = (s: S): Node => {
  const p = s.p;
  return {
    id: p.name,
    hidden: topOnly && p.level > 0,
    position: { x: (s.x ?? 0) - s.w / 2, y: (s.y ?? 0) - s.h / 2 },
    width: s.w,
    height: s.h,
    data: {
      label: (
        <div>
          <b>{p.name}</b> <small>({fanIn.get(p.name)} in)</small>
          <br />
          <small>
            {p.lines} lines, tests {p.testLines}
          </small>
        </div>
      ),
    },
    style: {
      width: s.w,
      height: s.h,
      fontSize: 12,
      padding: 4,
      border: `${typeof s.fx === 'number' ? 3 : p.level === 0 ? 2 : 1}px ${p.docs.length || !p.files.length ? 'solid' : 'dashed'} ${p.level === 0 ? '#2563eb' : '#888'}`,
      background: p.level === 0 ? '#eff6ff' : '#fff',
    },
  };
};

const PINS = 'primitives-pins';
const savePins = () => {
  try {
    localStorage.setItem(
      PINS,
      JSON.stringify(Object.fromEntries(sn.filter(s => typeof s.fx === 'number').map(s => [s.p.name, [s.fx, s.fy]])))
    );
  } catch {}
};
const pin = (n: Node, dragging: boolean) => {
  const s = byId.get(n.id)!;
  s.fx = n.position.x + s.w / 2;
  s.fy = n.position.y + s.h / 2;
  sim.alphaTarget(dragging ? 0.3 : 0).restart();
  if (!dragging) savePins();
};
const release = (names?: string[]) => {
  for (const s of names ? names.map(x => byId.get(x)!) : sn) s.fx = s.fy = null;
  savePins();
  sim.alpha(0.3).restart();
};
try {
  for (const [k, [x, y]] of Object.entries(
    JSON.parse(localStorage.getItem(PINS) ?? '{}') as Record<string, number[]>
  )) {
    const s = byId.get(k);
    if (s) {
      s.fx = x;
      s.fy = y;
    }
  }
} catch {}

configure(load());
sim.tick(250);
const initial = sn.map(make);

function App() {
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>(initial);
  const [v, setV] = useState(load);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [sel, setSel] = useState<string | null>(null);
  const [imports, setImports] = useState(true);
  const [relies, setRelies] = useState(true);
  const [label, setLabel] = useState('');
  const [top, setTop] = useState(false);
  useEffect(() => {
    sim.on('tick', () => setNodes(sn.map(make)));
    return () => void sim.on('tick', null);
  }, [setNodes]);
  useEffect(() => {
    configure(v);
    try {
      localStorage.setItem('primitives-forces', JSON.stringify(v));
    } catch {}
    sim.alpha(0.6).restart();
  }, [v]);
  useEffect(() => {
    topOnly = top;
    setNodes(sn.map(make));
    const e: Edge[] = [];
    if (top) {
      for (const [k, n] of rolled) {
        const [a, b] = k.split('\0');
        const back = rolled.get(`${b}\0${a}`);
        e.push({
          id: `top:${k}`,
          source: a,
          target: b,
          label: back ? `${n} and ${back} back` : `${n}`,
          style: back
            ? { stroke: '#dc2626', strokeWidth: 2 + Math.min(n, back) / 4 }
            : { stroke: '#2563eb', strokeWidth: 1 + Math.min(n, 30) / 6 },
        });
      }
      setEdges(e);
      return;
    }
    for (const p of data.primitives)
      if (p.under && byName.has(p.under))
        e.push({ id: `u:${p.name}`, source: p.under, target: p.name, style: { stroke: '#bbb', strokeWidth: 1 } });
    for (const l of data.links) {
      if (l.kind === 'imports' ? !imports : !relies) continue;
      e.push({
        id: `${l.kind}:${l.from}>${l.to}`,
        source: l.from,
        target: l.to,
        animated: false,
        style:
          l.kind === 'imports'
            ? { stroke: '#2563eb', strokeWidth: 1 + Math.min(l.count, 6) / 2 }
            : { stroke: '#d97706', strokeDasharray: '6 4' },
      });
    }
    setEdges(
      e.map(x => (sel && x.source !== sel && x.target !== sel ? { ...x, style: { ...x.style, opacity: 0.1 } } : x))
    );
  }, [imports, relies, sel, top, setEdges, setNodes]);
  const p = sel ? byName.get(sel) : undefined;
  const group = (title: string, items: { name: string; count: number }[]) =>
    items.length > 0 && (
      <div>
        <b>{title}</b>
        <ul style={{ margin: '2px 0' }}>
          {items.map(i => (
            <li key={i.name}>
              <a
                href="#"
                onClick={ev => {
                  ev.preventDefault();
                  setSel(i.name);
                }}
              >
                {i.name}
              </a>{' '}
              ({i.count})
            </li>
          ))}
        </ul>
      </div>
    );
  const list = (title: string, xs: string[]) => (
    <>
      <b>
        {title} ({xs.length})
      </b>
      <ul style={{ margin: '2px 0', paddingLeft: 18 }}>
        {xs.map(x => (
          <li key={x}>{x}</li>
        ))}
      </ul>
    </>
  );
  const rel = (kind: string, from: boolean) =>
    data.links
      .filter(l => l.kind === kind && (from ? l.from : l.to) === sel)
      .map(l => ({ name: from ? l.to : l.from, count: l.count }));
  return (
    <div style={{ display: 'flex', height: '100vh' }}>
      <div style={{ flex: 1, position: 'relative' }}>
        <div
          style={{ position: 'absolute', zIndex: 5, top: 8, left: 8, background: '#fffe', padding: 6, fontSize: 13 }}
        >
          <label>
            Label{' '}
            <select
              value={label}
              onChange={e => {
                setLabel(e.target.value);
                setSel(null);
              }}
            >
              <option value="">All</option>
              {labels.map(tag => (
                <option key={tag}>{tag}</option>
              ))}
            </select>
          </label>{' '}
          <label>
            <input type="checkbox" checked={top} onChange={e => setTop(e.target.checked)} /> top level, red = imports
            both ways
          </label>{' '}
          <label>
            <input type="checkbox" checked={imports} onChange={e => setImports(e.target.checked)} /> show import links
          </label>{' '}
          <label>
            <input type="checkbox" checked={relies} onChange={e => setRelies(e.target.checked)} /> show relies links
          </label>
          <div style={{ marginTop: 6 }}>
            {SLIDERS.map(([k, name, min, max, step]) => (
              <label key={k} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <span style={{ width: 150 }}>{name}</span>
                <input
                  type="range"
                  min={min}
                  max={max}
                  step={step}
                  value={v[k]}
                  onChange={e => setV({ ...v, [k]: +e.target.value })}
                />
                <span style={{ width: 36 }}>{v[k]}</span>
              </label>
            ))}
            <button
              onClick={() => {
                setV(DEFAULTS);
                release();
              }}
            >
              reset
            </button>
          </div>
        </div>
        <ReactFlow
          nodes={
            label ? nodes.map(n => (byName.get(n.id)?.labels.includes(label) ? n : { ...n, hidden: true })) : nodes
          }
          edges={edges}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onNodeClick={(_, n) => setSel(n.id)}
          onPaneClick={() => setSel(null)}
          onNodeDrag={(_, n) => pin(n, true)}
          onNodeDragStop={(_, n) => pin(n, false)}
          onNodeDoubleClick={(_, n) => release([n.id])}
          fitView
          minZoom={0.1}
        >
          <Background />
          <Controls />
        </ReactFlow>
      </div>
      <div style={{ width: 340, overflow: 'auto', padding: 12, borderLeft: '1px solid #ccc', fontSize: 13 }}>
        {p ? (
          <>
            <h3 style={{ margin: 0 }}>{p.name}</h3>
            <p>{p.what}</p>
            <div>under: {p.under ?? 'top level'}</div>
            <div>labels: {p.labels.join(', ') || 'none'}</div>
            <div>
              lines {p.lines}, tests {p.testLines}
            </div>
            {list('docs', p.docs)}
            {list('symbols', p.symbols)}
            {list('files', p.files)}
            {group('imports from', rel('imports', true))}
            {group('imported by', rel('imports', false))}
            {group('relies on', rel('relies', true))}
            {group('relied on by', rel('relies', false))}
          </>
        ) : (
          <p>Click a node.</p>
        )}
        <hr />
        {(['problems', 'undocumented', 'unplaced'] as const).map(k => (
          <details key={k}>
            <summary>
              {k} ({data[k].length})
            </summary>
            <ul style={{ paddingLeft: 18 }}>
              {data[k].map(x => (
                <li key={x}>{x}</li>
              ))}
            </ul>
          </details>
        ))}
      </div>
    </div>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
