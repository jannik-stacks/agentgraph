import { globSync, readdirSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, relative, resolve } from 'node:path'
import { parse } from 'yaml'

const ROOT = resolve(import.meta.dirname, '..')
const SKIP = new Set(['node_modules', '.git', '.claude', 'dist', 'coverage'])
const problems: string[] = []
const isFile = (p: string) => existsSync(p) && statSync(p).isFile()
const lineCount = (p: string) => readFileSync(p, 'utf8').split('\n').length - (readFileSync(p, 'utf8').endsWith('\n') ? 1 : 0)

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name) || join(dir, e.name) === join(ROOT, 'primitives')) continue
    if (e.isDirectory()) walk(join(dir, e.name), out)
    else out.push(join(dir, e.name))
  }
  return out
}
const all = walk(ROOT)

type Rec = { name: string; what: string; under?: string; files?: string[]; relies?: string[]; labels?: string[] }
const recs: (Rec & { fileList: string[] })[] = []
for (const sidecar of all.filter((f) => f.endsWith('/primitives.yaml'))) {
  const dir = dirname(sidecar)
  let list: Rec[]
  try { list = parse(readFileSync(sidecar, 'utf8')) ?? [] } catch (e) {
    problems.push(`${relative(ROOT, sidecar)}: ${(e as Error).message.split('\n')[0]}`); continue
  }
  if (!Array.isArray(list)) { problems.push(`${relative(ROOT, sidecar)}: not a list`); continue }
  for (const r of list) {
    const fileList: string[] = []
    for (const g of r.files ?? []) {
      const hits = globSync(g, { cwd: dir }).map((f) => join(dir, f)).filter((f) => isFile(f) && !f.endsWith('/primitives.yaml'))
      if (!hits.length) problems.push(`${r.name}: glob matches nothing: ${g}`)
      fileList.push(...hits.map((f) => relative(ROOT, f)))
    }
    recs.push({ ...r, fileList: [...new Set(fileList)] })
  }
}

const byName = new Map<string, (typeof recs)[number]>()
for (const r of recs) {
  if (byName.has(r.name)) problems.push(`duplicate name: ${r.name}`)
  byName.set(r.name, r)
}
const owner = new Map<string, string>()
for (const r of recs) for (const f of r.fileList) {
  if (owner.has(f) && owner.get(f) !== r.name) problems.push(`file in several primitives: ${f} (${owner.get(f)}, ${r.name})`)
  else owner.set(f, r.name)
}
for (const r of recs) {
  if (r.under && !byName.has(r.under)) problems.push(`${r.name}: unknown under: ${r.under}`)
  for (const n of r.relies ?? []) if (!byName.has(n)) problems.push(`${r.name}: unknown relies: ${n}`)
}
for (const f of all) {
  const rel = relative(ROOT, f)
  const wanted = /\.tsx?$/.test(rel) && (rel.startsWith('src/') || (rel.startsWith('harnesses/') && !rel.slice(10).includes('/') && rel.endsWith('.ts')))
  if (wanted && !owner.has(rel)) problems.push(`file in no primitive: ${rel}`)
}

const specRe = /(?:from\s*|import\s*\(\s*|import\s+)['"]([^'"]+)['"]/g
function importsOf(rel: string): string[] {
  const out: string[] = []
  for (const m of readFileSync(join(ROOT, rel), 'utf8').matchAll(specRe)) {
    if (!m[1].startsWith('.')) continue
    const base = resolve(ROOT, dirname(rel), m[1])
    const hit = ['', '.ts', '.tsx', '/index.ts'].map((x) => base + x).find(isFile)
    if (hit) out.push(relative(ROOT, hit))
  }
  return out
}
const tests = all.filter((f) => f.startsWith(join(ROOT, 'tests') + '/') && /\.tsx?$/.test(f)).map((f) => relative(ROOT, f))
const testImports = tests.map((t) => ({ t, lines: lineCount(join(ROOT, t)), imps: new Set(importsOf(t)) }))

const linkCount = new Map<string, number>()
const links: { from: string; to: string; kind: string; count: number }[] = []
for (const r of recs) for (const f of r.fileList) for (const imp of importsOf(f)) {
  const to = owner.get(imp)
  if (to && to !== r.name) linkCount.set(`${r.name}\0${to}`, (linkCount.get(`${r.name}\0${to}`) ?? 0) + 1)
}
for (const [k, count] of linkCount) { const [from, to] = k.split('\0'); links.push({ from, to, kind: 'imports', count }) }
for (const r of recs) for (const to of r.relies ?? []) links.push({ from: r.name, to, kind: 'relies', count: 1 })

const level = (r: Rec, seen = new Set<string>()): number =>
  r.under && byName.has(r.under) && !seen.has(r.name) ? 1 + level(byName.get(r.under)!, seen.add(r.name)) : 0
const parts = (name: string, seen = new Set<string>()): string[] => {
  if (seen.has(name)) return []
  seen.add(name)
  return [...byName.get(name)!.fileList, ...recs.filter((c) => c.under === name).flatMap((c) => parts(c.name, seen))]
}
const deep = new Map(recs.toSorted((a, b) => level(a) - level(b)).flatMap((r) => r.fileList.map((f) => [f, r.name] as const)))
const out = execFileSync('node', ['bin/refs.mjs', '--pairs'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } })
const hits = out.split('\n').filter(Boolean).map((l) => l.split(' ')).map(([page, ref]) => ({ page, ref, name: deep.get(ref.split('#')[0]) }))
const top = (refs: string[]) => [...new Set(refs)].sort((a, b) => refs.filter((x) => x === b).length - refs.filter((x) => x === a).length).slice(0, 8)
const primitives = recs.map((r) => {
  const mine = hits.filter((h) => h.name === r.name), files = parts(r.name)
  return {
    name: r.name, what: r.what, under: r.under ?? null, labels: r.labels ?? [], relies: r.relies ?? [],
    level: level(r), lines: [...new Set(files)].reduce((s, f) => s + lineCount(join(ROOT, f)), 0), files: r.fileList, docs: [...new Set(mine.map((h) => h.page))],
    testLines: testImports.filter((t) => files.some((f) => t.imps.has(f))).reduce((s, t) => s + t.lines, 0),
    symbols: top(mine.map((h) => h.ref).filter((x) => x.includes('#'))),
  }
})
const undocumented = primitives.filter((p) => p.files.length && !p.docs.length).map((p) => p.name)
writeFileSync(join(ROOT, 'primitives/primitives.json'), JSON.stringify({ primitives, links, problems, undocumented, unplaced: [...new Set(hits.filter((h) => !h.name).map((h) => h.page))] }, null, 2))
console.log(`${primitives.length} primitives, ${links.length} links, ${problems.length} problems`)
