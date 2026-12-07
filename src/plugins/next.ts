import { formatReason, type Run } from '../record.ts';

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
