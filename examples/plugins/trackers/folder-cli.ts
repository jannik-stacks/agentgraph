import { basename, dirname } from 'node:path';
import { Effect, type Layer } from 'effect';
import { makeSubject } from '../../../src/event.ts';
import { isBotLogin } from '../../../src/plugins/subjects.ts';
import type { Graph } from '../../../src/folder.ts';
import { parseLabelPatch, parseLabels } from '../../../src/labels.ts';
import { readLoopHolder } from '../../../src/owner.ts';
import type { CliHost, CliVerb } from '../../../src/plugin.ts';
import { formatInstanceFlags, formatShellWord } from '../../../src/status.ts';
import {
  findSubjects,
  ReadTracker,
  runSubjectRequest,
  SaySubject,
  Subjects,
  writeSubject,
} from '../../../src/subjects.ts';
import {
  findBranch,
  findBranchSubject,
  findPull,
  mergePull,
  PullExport,
  PullReview,
  runPullRequest,
  writeClosedIssue,
} from '../../../src/plugins/pulls.ts';

export const writeTriggeringIssue = async (
  graph: Graph,
  tracker: Layer.Layer<Subjects>,
  text: string,
  author: string,
  workflow?: string,
  more: string[] = []
): Promise<number> => {
  const labelled = Object.values(graph.workflows).flatMap(w =>
    w.on.issues?.label ? [[w.name, w.on.issues.label]] : []
  );
  const picked = labelled.filter(([name]) => (workflow ?? name) === name);
  const label = picked.length === 1 ? picked[0]![1]! : undefined;
  if (!label)
    throw new Error(`name one workflow with a label: --workflow ${picked.map(([name]) => name).join('|') || '<name>'}`);
  if (labelled.filter(([, l]) => l === label).length > 1) throw new Error(`${label} starts more than one workflow`);
  if (isBotLogin(author) || (graph.trust && !graph.trust.includes(author)))
    throw new Error(`${author} may not start runs on this graph`);
  const [title = '', ...body] = text.split('\n');
  const applied = await Effect.runPromise(
    writeSubject(0, {
      kind: 'issue',
      title,
      body: body.join('\n').trim(),
      labels: [...new Set([label, ...more])],
    }).pipe(Effect.provide(tracker))
  );
  if (!applied.ok || !applied.id) throw new Error(applied.reason ?? 'tracker did not return an issue number');
  return Number(applied.id);
};

const findPullSubject = (data: string, n: number) =>
  Effect.gen(function* () {
    const pull = findPull(yield* findSubjects(), n, yield* findBranch(data, n));
    return (pull && (yield* findBranchSubject(data, pull.pull.branch))) ?? makeSubject((yield* Subjects).tracker, n);
  });

const readNumber = (verb: string, args: string[], host: CliHost) => {
  const n = Number(args[0]);
  return Number.isInteger(n) && n > 0 ? n : host.fail(`${verb} takes an issue number\nsee agi ${verb} --help`);
};

const send = <A, E>(host: CliHost, effect: Effect.Effect<A, E, Subjects>, trust?: readonly string[]) =>
  Effect.runPromise(effect.pipe(Effect.provide(host.layer(trust)))).catch((e: Error) => host.fail(e.message, 1));

const local: Record<string, CliVerb> = {
  open: {
    args: 'text',
    flags: ['workflow', 'label', 'run-label'],
    description: 'opens an issue on the folder tracker and drives it until it waits or ends',
    run: async ({ args, flags }, host) => {
      const { instance: i } = host;
      const text = args.join(' ').trim();
      if (!text) host.fail('open takes the issue text\nsee agi open --help');
      const labels = (() => {
        try {
          return parseLabels(parseLabelPatch(flags['run-label'] ?? []));
        } catch (e) {
          return host.fail((e as Error).message);
        }
      })();
      const graph = (await host.prepare('Nothing was filed.')) as Graph;
      if (flags['run-label'] && readLoopHolder(i.checkout))
        host.fail(
          `a loop drives this repo, so the run is not started here: open without --run-label, then agi label <run id>${formatInstanceFlags(i.checkout, dirname(i.dir), basename(i.dir))}`
        );
      const issue = await writeTriggeringIssue(
        graph,
        host.layer(graph.trust),
        text,
        i.owner,
        flags.workflow?.at(-1),
        flags.label
      ).catch((e: Error) => host.fail(e.message));
      console.log(`#${issue} ${text.split('\n')[0]}`);
      return host.drive(issue, labels);
    },
  },
  say: {
    args: 'n text',
    flags: ['line', 'label'],
    description: 'a comment to the agent on issue n, then drives it',
    run: async ({ args, flags }, host) => {
      const n = readNumber('say', args, host);
      const text = args.slice(1).join(' ').trim();
      if (!text) host.fail('say takes text\nsee agi say --help');
      const subject = await send(host, findPullSubject(host.instance.data, n));
      await host.prepare('Nothing was posted.');
      const line = flags.line?.at(-1);
      if (line) {
        const [, path, at] = /^(.+):(\d+)$/.exec(line) ?? host.fail('--line takes <path>:<line>');
        await send(
          host,
          runPullRequest(PullReview, host.instance.data, n, {
            kind: 'comment',
            comment: { body: text, path: path!, line: Number(at) },
          })
        );
      } else await send(host, runSubjectRequest(SaySubject, n, { text }));
      if (flags.label) await send(host, writeSubject(subject, { kind: 'label', add: flags.label, remove: [] }));
      return host.drive(Number(subject.id));
    },
  },
  review: {
    args: 'n approve|changes text',
    description: "a review of issue n's pull request; changes drives it",
    run: async ({ args }, host) => {
      const verdict = ({ approve: 'approved', changes: 'changes_requested' } as const)[
        args[1] as 'approve' | 'changes'
      ];
      if (!verdict) host.fail('review takes approve or changes');
      const n = readNumber('review', args, host);
      const subject = await send(host, findPullSubject(host.instance.data, n));
      if (verdict === 'changes_requested') await host.prepare('Nothing was posted.');
      else await host.sync();
      const body = args.slice(2).join(' ').trim();
      await send(host, runPullRequest(PullReview, host.instance.data, n, { kind: verdict, comment: { body } }));
      if (verdict === 'changes_requested') return host.drive(Number(subject.id));
      console.log(`approved #${n}`);
    },
  },
  merge: {
    args: 'n',
    description: "merges issue n's pull request and closes the issue",
    run: async ({ args }, host) => {
      const n = readNumber('merge', args, host);
      await host.sync();
      const pull = await send(host, mergePull(host.instance.data, n));
      console.log(`${pull.base} at ${pull.head.slice(0, 7)} in agentgraph`);
      return host.report(n, true);
    },
  },
  export: {
    args: 'n',
    flags: ['as', 'patch'],
    description: "writes issue n's branch into your repo again",
    run: async ({ args, flags }, host) => {
      const n = readNumber('export', args, host);
      const as = flags.as?.at(-1);
      const patch = flags.patch?.at(-1);
      const result = await send(
        host,
        runPullRequest(PullExport, host.instance.data, n, {
          checkout: host.instance.checkout,
          ...(as && { as }),
          ...(patch && { patch }),
        })
      );
      if (!result) return host.fail(`#${n} has no pull request`, 1);
      if ('why' in result) return host.fail(patch ? result.why : `${result.why}; try --as <branch> or --patch <file>`, 1);
      if (!patch) return host.report(n, false, result);
      console.log(`${result.stat}\nPatch: ${result.ref}    git am ${formatShellWord(result.ref)}`);
    },
  },
  close: {
    args: 'n',
    description: 'closes issue n',
    run: async ({ args }, host) => {
      const n = readNumber('close', args, host);
      const closed = await send(host, writeClosedIssue(host.instance.data, n));
      console.log(closed.length ? `closed #${closed.join(' and #')}` : `nothing open on #${n}`);
    },
  },
};

const ensureLocal = async (verb: string, host: CliHost) => {
  const read = await send(host, Effect.flatMap(Subjects, s => s.send(ReadTracker, undefined)));
  if (!read.local) host.fail(`${verb} works on a local tracker; on this tracker, open issues and comment there`);
};

export const verbs = Object.fromEntries(
  Object.entries(local).map(([name, verb]) => [
    name,
    { ...verb, run: async (input, host) => (await ensureLocal(name, host), verb.run(input, host)) },
  ])
) satisfies Record<string, CliVerb>;
