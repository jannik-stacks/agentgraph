import '@xyflow/react/dist/style.css'
import { Background, Controls, ReactFlow, useEdgesState, useNodesState, type Edge, type Node } from '@xyflow/react'
import { useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import data from './primitives.json'

type P = (typeof data.primitives)[number]
const W = 220, H = 64, GAP = 16, INDENT = 24
const byName = new Map(data.primitives.map((p) => [p.name, p]))
const label = (p: P) => `${p.lines} lines, tests ${p.testLines}`

function layout(): Node[] {
  const seen = new Set<string>()
  const maxLevel = Math.max(0, ...data.primitives.map((p) => p.level))
  const colW = W + maxLevel * INDENT + 60
  const nodes: Node[] = []
  const visit = (p: P, col: number, row: { y: number }) => {
    if (seen.has(p.name)) return
    seen.add(p.name)
    nodes.push({
      id: p.name, position: { x: col * colW + p.level * INDENT, y: row.y },
      data: { label: <div><b>{p.name}</b><br /><small>{label(p)}</small></div> },
      style: { width: W, height: H, fontSize: 12, padding: 4, border: `${p.level === 0 ? 2 : 1}px ${p.docs.length || !p.files.length ? 'solid' : 'dashed'} ${p.level === 0 ? '#2563eb' : '#888'}`, background: p.level === 0 ? '#eff6ff' : '#fff' },
    })
    row.y += H + GAP
    for (const c of data.primitives.filter((c) => c.under === p.name)) visit(c, col, row)
  }
  data.primitives.filter((p) => !p.under || !byName.has(p.under)).forEach((p, i) => visit(p, i, { y: 0 }))
  return nodes
}

function App() {
  const initial = useMemo(layout, [])
  const [nodes, setNodes, onNodesChange] = useNodesState(initial)
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([])
  const [sel, setSel] = useState<string | null>(null)
  const [imports, setImports] = useState(true)
  const [relies, setRelies] = useState(true)
  useEffect(() => setNodes(layout()), [setNodes])
  useEffect(() => {
    const e: Edge[] = []
    for (const p of data.primitives) if (p.under && byName.has(p.under)) e.push({ id: `u:${p.name}`, source: p.under, target: p.name, style: { stroke: '#bbb', strokeWidth: 1 } })
    for (const l of data.links) {
      if (l.kind === 'imports' ? !imports : !relies) continue
      e.push({
        id: `${l.kind}:${l.from}>${l.to}`, source: l.from, target: l.to, animated: false,
        style: l.kind === 'imports' ? { stroke: '#2563eb', strokeWidth: 1 + Math.min(l.count, 6) / 2 } : { stroke: '#d97706', strokeDasharray: '6 4' },
      })
    }
    setEdges(e.map((x) => (sel && x.source !== sel && x.target !== sel ? { ...x, style: { ...x.style, opacity: 0.1 } } : x)))
  }, [imports, relies, sel, setEdges])
  const p = sel ? byName.get(sel) : undefined
  const group = (title: string, items: { name: string; count: number }[]) => items.length > 0 && (
    <div><b>{title}</b><ul style={{ margin: '2px 0' }}>{items.map((i) => <li key={i.name}><a href="#" onClick={(ev) => { ev.preventDefault(); setSel(i.name) }}>{i.name}</a> ({i.count})</li>)}</ul></div>
  )
  const list = (title: string, xs: string[]) => <><b>{title} ({xs.length})</b><ul style={{ margin: '2px 0', paddingLeft: 18 }}>{xs.map((x) => <li key={x}>{x}</li>)}</ul></>
  const rel = (kind: string, from: boolean) => data.links.filter((l) => l.kind === kind && (from ? l.from : l.to) === sel).map((l) => ({ name: from ? l.to : l.from, count: l.count }))
  return (
    <div style={{ display: 'flex', height: '100vh' }}>
      <div style={{ flex: 1, position: 'relative' }}>
        <div style={{ position: 'absolute', zIndex: 5, top: 8, left: 8, background: '#fffe', padding: 6, fontSize: 13 }}>
          <label><input type="checkbox" checked={imports} onChange={(e) => setImports(e.target.checked)} /> show import links</label>{' '}
          <label><input type="checkbox" checked={relies} onChange={(e) => setRelies(e.target.checked)} /> show relies links</label>
        </div>
        <ReactFlow nodes={nodes} edges={edges} onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} onNodeClick={(_, n) => setSel(n.id)} onPaneClick={() => setSel(null)} fitView minZoom={0.1}>
          <Background /><Controls />
        </ReactFlow>
      </div>
      <div style={{ width: 340, overflow: 'auto', padding: 12, borderLeft: '1px solid #ccc', fontSize: 13 }}>
        {p ? <>
          <h3 style={{ margin: 0 }}>{p.name}</h3><p>{p.what}</p>
          <div>under: {p.under ?? 'top level'}</div>
          <div>labels: {p.labels.join(', ') || 'none'}</div>
          <div>lines {p.lines}, tests {p.testLines}</div>
          {list('docs', p.docs)}{list('symbols', p.symbols)}{list('files', p.files)}
          {group('imports from', rel('imports', true))}{group('imported by', rel('imports', false))}
          {group('relies on', rel('relies', true))}{group('relied on by', rel('relies', false))}
        </> : <p>Click a node.</p>}
        <hr />{(['problems', 'undocumented', 'unplaced'] as const).map((k) => (
          <details key={k}><summary>{k} ({data[k].length})</summary><ul style={{ paddingLeft: 18 }}>{data[k].map((x) => <li key={x}>{x}</li>)}</ul></details>
        ))}
      </div>
    </div>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
