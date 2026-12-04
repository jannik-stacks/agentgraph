import { globSync, readdirSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs'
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
const own = new Map(recs.map((r) => [r.name, r.fileList.reduce((s, f) => s + lineCount(join(ROOT, f)), 0)]))
const total = (name: string, seen = new Set<string>()): number => {
  if (seen.has(name)) return 0
  seen.add(name)
  return own.get(name)! + recs.filter((c) => c.under === name).reduce((s, c) => s + total(c.name, seen), 0)
}
const primitives = recs.map((r) => ({
  name: r.name, what: r.what, under: r.under ?? null, labels: r.labels ?? [], relies: r.relies ?? [],
  level: level(r), lines: own.get(r.name)!, total: total(r.name),
  testLines: testImports.filter((t) => r.fileList.some((f) => t.imps.has(f))).reduce((s, t) => s + t.lines, 0),
  files: r.fileList,
}))
writeFileSync(join(ROOT, 'primitives/primitives.json'), JSON.stringify({ primitives, links, problems }, null, 2))
console.log(`${primitives.length} primitives, ${links.length} links, ${problems.length} problems`)
