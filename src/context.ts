import { formatSpend } from './trace.ts';
import { type Subject } from './event.ts';
import { formatFailedTryFeedback, formatOutcomeDetail } from './workflow.ts';
import { type CheckEntry, type Run, type Trace } from './record.ts';

const secrets = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:gh[pousr]_|github_pat_)\w{20,}/g,
  /\bsk-[\w-]{16,}/g,
  /\bxox[abp]-[\w-]{10,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bnpm_\w{30,}/g,
  /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/g,
  /\b(bearer\s+)[\w.~+/-]{12,}=*/gi,
  /\b(\w*(?:key|token|secret|password)\w*["']?\s*[=:]\s*["']?)[^\s"']{12,}/gi,
];

export const formatRedactedText = (text: string, hidden: readonly string[] = []) => {
  const known = hidden.filter(Boolean).flatMap(value => [value, JSON.stringify(value).slice(1, -1)]);
  const cleaned = known.reduce((value, secret) => value.replaceAll(secret, '[redacted]'), text);
  return secrets.reduce(
    (value, pattern) => value.replace(pattern, (_, keep) => `${typeof keep === 'string' ? keep : ''}[redacted]`),
    cleaned
  );
};

const clip = (text: string, max: number) => {
  const one = formatRedactedText(text).replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max / 2)} ... ${one.slice(-max / 2)}`;
};

const checked = (e: CheckEntry) => {
  const on = e.item ? ` on ${clip(e.item.split('\n')[0]!, 120)}` : '';
  return `${e.at} ${e.step}, check ${e.check.check}${on}: ${e.check.pass ? 'pass' : `FAIL ${clip(e.check.findings ?? '', 400)}`}`;
};

const entry = (t: Trace): string | undefined => {
  if ('prompt' in t) return `prompt: ${clip(t.prompt.prompt, 1500)}`;
  if ('session' in t) return `session ended ${t.session.ended}, ${formatSpend(t.session)}`;
  if ('applied' in t) {
    const { proposal: p, ok, reason } = t.applied;
    if (p.kind === 'react') return;
    const { kind: _kind, ...fields } = p;
    return `applied ${p.kind} ${ok ? 'ok' : `refused: ${reason}`}: ${clip(JSON.stringify(fields), 200)}`;
  }
  if ('outcome' in t) {
    const o = t.outcome;
    const why = o.kind === 'failed' ? formatFailedTryFeedback(o) : formatOutcomeDetail(o);
    return `outcome ${o.kind}${why ? `: ${clip(why, 300)}` : ''} -> ${t.run.step} ${t.run.status}`;
  }
  if (!('sessionEvent' in t)) return;
  const e = t.sessionEvent;
  if (e.type === 'text' || e.type === 'thinking') return `${e.type}: ${clip(e.text, 600)}`;
  if (e.type !== 'tool') return;
  const how = e.denied ? 'denied' : e.exit !== undefined ? `exit ${e.exit}` : e.ok === false ? 'failed' : 'ok';
  return `tool ${e.name} ${clip(JSON.stringify(e.input ?? {}), 200)} ${how}${e.output ? `: ${clip(e.output, 300)}` : ''}`;
};

const shorten = (entries: string[], max = 8000) => {
  if (entries.join('\n').length <= max) return entries;
  const fit = (list: string[]) => {
    let room = max / 2;
    return list.findIndex(e => (room -= e.length + 1) < 0);
  };
  const head = fit(entries);
  const tail = entries.length - fit([...entries].reverse());
  const cut = entries.slice(head, tail).map(e => /^\d+ (tool \S+|\w+)/.exec(e)?.[1] ?? '');
  const tally = [...new Set(cut)].map(k => `${k} ${cut.filter(c => c === k).length}`).join(', ');
  return [...entries.slice(0, head), `... ${cut.length} entries cut: ${tally}`, ...entries.slice(tail)];
};

export function transcript(
  subject: Subject | undefined,
  runs: { run: Run; lines: Trace[]; checks: CheckEntry[]; spend: Parameters<typeof formatSpend>[0] }[],
  budget = 60_000
): string {
  const agents = new Map<string, string>();
  const rendered = runs.map(({ run, lines, checks, spend }) => {
    const sections = [{ head: '', entries: [] as string[] }];
    lines.forEach((t, n) => {
      if ('prompt' in t) {
        const p = t.prompt;
        agents.set(p.agent, `### ${p.agent} (${p.harness}${p.model ? `, ${p.model}` : ''})\n\n${clip(p.system, 2000)}`);
        const on = t.item ? ` on ${clip(t.item.split('\n')[0]!, 120)}` : '';
        sections.push({ head: `### ${t.step}, ${p.agent}, ${p.resume ? 'resumed' : 'fresh'}${on}`, entries: [] });
      }
      const line = entry(t);
      if (line) sections.at(-1)!.entries.push(`${n + 1} ${line}`);
    });
    if (checks.length > 0) sections.push({ head: '### Checks', entries: checks.map(checked) });
    const head = `## Run ${run.id} (${run.workflow}, ${run.status}, ${formatSpend(spend)})`;
    const ends = sections.flatMap(s => s.entries.filter(e => /^\d+ (session|outcome)/.test(e)));
    return {
      full: [head, ...sections.flatMap(s => [s.head, shorten(s.entries).join('\n')].filter(Boolean))].join('\n\n'),
      short: [head, 'Shortened to fit: how sessions ended and the outcomes.', ends.join('\n')].join('\n\n'),
    };
  });
  const top = [
    `# Traces of #${subject?.id}`,
    "Runs on this issue, oldest first. Each entry starts with its line in that run's trace.",
    ...(agents.size > 0 ? [`## Agents\n\n${[...agents.values()].join('\n\n')}`] : []),
  ];
  const parts = rendered.map(r => r.full);
  const size = () => [...top, ...parts].join('\n\n').length;
  for (let i = 0; i < parts.length - 1 && size() > budget; i++) parts[i] = rendered[i]!.short;
  const text = [...top, ...parts].join('\n\n');
  return text.length <= budget
    ? text
    : `${text.slice(0, budget / 4)}\n\n... cut to ${budget} characters, the newest kept\n\n${text.slice((-budget * 3) / 4)}`;
}

export const formatSqueezed = (text: string, max = 1500) =>
  text.length <= max ? text.trim() : `${text.slice(0, max / 2).trim()}\n...\n${text.slice(-max / 2).trim()}`;
