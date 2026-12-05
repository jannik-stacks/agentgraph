import { type WorkflowGraph, formatStepDoer, getStepKind, getTrackerWrites } from './graph.ts';

export type ChipKind = 'who' | 'checks' | 'writes' | 'how';

export type Chip = {
  kind: ChipKind;
  glyph?: 'stop' | 'checks' | 'writes' | 'traces' | 'aside' | 'each';
  label: string;
  tip: string;
};

export const makeStepChips = (node: WorkflowGraph['nodes'][number], hidden: ReadonlySet<string>): Chip[] => {
  const { step, agent, checks } = node;
  const chips: Chip[] = [];
  const n = checks.length;
  const name = 'agent' in step.does && step.does.agent;
  const written = agent ? getTrackerWrites(agent) : [];
  const readers = [...(agent?.reads ? [formatStepDoer(step)] : []), ...checks.filter(c => c.traces).map(c => c.agent)];
  if (getStepKind(step) === 'human')
    chips.push({
      kind: 'who',
      label: 'you decide',
      tip: 'Waits for you. Approve or merge to go on; request changes to send it back.',
    });
  if (agent?.model !== undefined)
    chips.push({
      kind: 'who',
      label: agent.model,
      tip: `${name} runs on the model alias ${agent.model}, which the proxy maps to a model. Set by model in agents/${name}.md.`,
    });
  for (const c of checks.filter(c => c.mode === 'stop'))
    chips.push({ kind: 'checks', glyph: 'stop', label: c.name, tip: `If ${c.name} fails, the run stops at once.` });
  if (n > 0)
    chips.push({
      kind: 'checks',
      glyph: 'checks',
      label: `${n} ${n === 1 ? 'check' : 'checks'}`,
      tip: `${n === 1 ? 'One check runs' : `${n} checks run`} after each try: ${checks.map(c => c.name).join(', ')}.`,
    });
  if (written.length)
    chips.push({
      kind: 'writes',
      glyph: 'writes',
      label: written.map(k => (k === 'pull_request' ? 'pr' : k)).join(' '),
      tip: `${name} can write to the tracker: ${written.join(', ')}. The engine refuses anything else. Set by returns in agents/${name}.md.`,
    });
  if (readers.length > 0)
    chips.push({
      kind: 'how',
      glyph: 'traces',
      label: 'reads traces',
      tip: `${readers.join(' and ')} read the traces of the runs on the issue: each session's prompt, thinking, tool calls and replies, not only the change.`,
    });
  if ('wait' in step.does && step.back)
    chips.push({
      kind: 'how',
      glyph: 'aside',
      label: 'answers asides',
      tip: "A plain comment or question here is answered by a fork of the earlier step's session, in your thread; the run keeps waiting.",
    });
  if (node.beside)
    chips.push({
      kind: 'how',
      label: `with ${node.beside.join(', ')}`,
      tip: `Runs at the same time as ${node.beside.join(' and ')}, in a fresh session on the same checkout.`,
    });
  if (step.each !== undefined) {
    const unit = step.each === 'hunks' || step.each === 'files' ? step.each.slice(0, -1) : undefined;
    chips.push({
      kind: 'how',
      glyph: 'each',
      label: `each ${unit ?? 'item'}`,
      tip: unit
        ? `Runs once per ${unit}, each in a fresh session.`
        : `Runs once per line that ${step.each} prints, each in a fresh session.`,
    });
  }
  return chips.filter(c => !hidden.has(c.kind));
};

const chipWidth = (chip: Chip) => 8 + (chip.glyph ? 16 : 0) + chip.label.length * 6.1;
const chipGap = 6;
const maxLines = 3;

const splitStepChipsIntoRows = (chips: Chip[], width: number): Chip[][] => {
  const lines: Chip[][] = [];
  let used = Infinity;
  for (const [i, chip] of chips.entries()) {
    const w = chipWidth(chip);
    if (used + chipGap + w <= width) {
      lines.at(-1)!.push(chip);
      used += chipGap + w;
      continue;
    }
    if (lines.length === maxLines) {
      const last = lines.at(-1)!;
      const rest = chips.slice(i);
      const more = (): Chip => ({
        kind: 'how',
        label: `+${rest.length} more`,
        tip: `Also ${rest.map(c => c.label).join(', ')}.`,
      });
      while (last.length > 1 && last.reduce((sum, c) => sum + chipWidth(c) + chipGap, chipWidth(more())) > width)
        rest.unshift(last.pop()!);
      last.push(more());
      break;
    }
    lines.push([chip]);
    used = w;
  }
  return lines;
};

export const splitStepChips = (chips: Chip[], width: number) => {
  const who = chips.filter(c => c.kind === 'who');
  const title = who.length === 1 ? who[0] : undefined;
  return {
    title,
    rows: splitStepChipsIntoRows(
      chips.filter(c => c !== title),
      width
    ),
  };
};
