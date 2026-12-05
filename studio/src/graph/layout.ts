import type { WorkflowGraph } from './graph.ts';
import { makeStepChips, splitStepChips } from './chips.ts';

type Box = { x: number; y: number; width: number; height: number };
export type CanvasPoint = { x: number; y: number };

const pillHeight = 28;
const pad = 28;
const header = 36;
const rowGap = 36;
const stepGap = 64;
const endGap = 32;
const lane = 26;
const nest = 14;

const stepWidth = 268;
export const chipRoom = stepWidth - 22;
const triggerMax = 150;

export type WorkflowLayoutLane = {
  workflow: string;
  frame: Box;
  nodes: { id: string; kind: 'trigger' | 'step' | 'done'; step?: string; box: Box }[];
  backs: { edge: WorkflowGraph['edges'][number]; points: CanvasPoint[] }[];
};

export type Start = { workflow: string; step: string; target: string };

export const makeWorkflowLayout = (
  graphs: { workflow: string; graph: WorkflowGraph }[],
  starts: Start[],
  hidden: ReadonlySet<string>
) => {
  const gutter = 16 + nest * starts.length;
  const lines = Math.max(
    0,
    ...graphs.flatMap(g => g.graph.nodes.map(n => splitStepChips(makeStepChips(n, hidden), chipRoom).rows.length))
  );
  const stepHeight = 62 + 20 * lines;
  let top = 0;
  const rows = graphs.map(({ workflow, graph }): WorkflowLayoutLane => {
    const backEdges = graph.edges
      .filter(e => e.kind === 'back')
      .map(e => ({ e, span: Math.abs(findStepIndex(graph, e.from) - findStepIndex(graph, e.to)) }))
      .toSorted((a, b) => a.span - b.span);
    const above = backEdges.length ? 20 + (backEdges.length - 1) * lane + 16 : 0;
    const stepTop = top + header + above;
    const mid = stepTop + stepHeight / 2;
    let x = gutter + pad;
    const place = (
      id: string,
      kind: WorkflowLayoutLane['nodes'][number]['kind'],
      width: number,
      height: number,
      step?: string
    ) => {
      const node = { id, kind, ...(step && { step }), box: { x, y: mid - height / 2, width, height } };
      x += width;
      return node;
    };
    const triggerWidth = Math.min(triggerMax, Math.ceil(18 + graph.trigger.length * 5.9));
    const nodes = [place(`${workflow}:trigger`, 'trigger', triggerWidth, pillHeight)];
    graph.nodes.forEach((n, i) => {
      x += i ? stepGap : endGap;
      nodes.push(place(`${workflow}/${n.step.name}`, 'step', stepWidth, stepHeight, n.step.name));
    });
    x += endGap;
    nodes.push(place(`${workflow}:done`, 'done', 64, pillHeight));
    const getStepBox = (step: string) => nodes.find(n => n.step === step)!.box;
    const backs = backEdges.map(({ e }, k) => {
      const from = getStepBox(e.from);
      const to = getStepBox(e.to);
      const y = stepTop - 20 - k * lane;
      const out = from.x + from.width * 0.3 + k * nest;
      const into = to.x + to.width * 0.7 - k * nest;
      return { edge: e, points: [p(out, stepTop), p(out, y), p(into, y), p(into, stepTop - 4)] };
    });
    const frame = { x: gutter, y: top, width: x + pad - gutter, height: header + above + stepHeight + pad };
    top += frame.height + rowGap;
    return { workflow, frame, nodes, backs };
  });
  const routes = starts.map((s, k) => {
    const from = rows.find(r => r.workflow === s.workflow)!;
    const box = from.nodes.find(n => n.step === s.step)!.box;
    const to = rows.find(r => r.workflow === s.target)!.nodes[0]!.box;
    const cx = box.x + box.width / 2;
    const below = from.frame.y + from.frame.height + 12 + (k % 3) * 8;
    const side = gutter - 8 - k * nest;
    const ty = to.y + to.height / 2;
    return { ...s, points: [p(cx, box.y + box.height), p(cx, below), p(side, below), p(side, ty), p(to.x - 4, ty)] };
  });
  return { rows, starts: routes };
};

const p = (x: number, y: number): CanvasPoint => ({ x, y });
const findStepIndex = (graph: WorkflowGraph, step: string) => graph.nodes.findIndex(n => n.step.name === step);
