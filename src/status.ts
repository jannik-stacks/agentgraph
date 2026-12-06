import { formatReason, type Run } from './record.ts';

export const findRunsWaitingOnPeople = <R extends Pick<Run, 'id' | 'status' | 'waiting' | 'parent' | 'started'>>(
  runs: readonly R[]
) =>
  runs
    .filter(
      run =>
        run.status === 'waiting' &&
        !runs.some(c => c.parent === run.id && run.waiting && 'id' in run.waiting && run.waiting.id === c.id)
    )
    .toSorted((a, b) => b.started.localeCompare(a.started));

export const formatShellWord = (word: string) =>
  /^[\w./@:+=-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

export const formatInstanceFlags = (repo?: string, data?: string, name?: string) =>
  `${repo ? ` --repo ${formatShellWord(repo)}` : ''}${data ? ` --data ${formatShellWord(data)}` : ''}${name ? ` --instance ${formatShellWord(name)}` : ''}`;

export const formatNextSteps = (
  run: Pick<Run, 'id' | 'workflow' | 'subject' | 'status' | 'reason' | 'waiting'>,
  github?: string,
  flags = '',
  verbs: readonly string[] = []
) => {
  const reason = formatReason(run);
  const issue = github && `https://github.com/${github}/issues/${run.subject.id}`;
  const n = run.subject.id;
  return [
    `${run.id} ${run.workflow} #${n} is ${run.status}${reason ? `: ${reason}` : ''}`,
    ...(run.waiting && 'why' in run.waiting
      ? []
      : issue
        ? [reason ? `  Answer at ${issue}` : `  Review the PR linked from ${issue}`]
        : (reason ? [`say ${n} "<answer>"`] : [`merge ${n}`, `review ${n} changes "<why>"`])
            .filter(step => verbs.includes(step.split(' ')[0]!))
            .map(step => `  agi ${step}${flags}`)),
  ];
};
