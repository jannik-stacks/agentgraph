import { formatReason, type Run } from '../record.ts';

export const isIssueLinkSource = (subject?: { plugin: string }) => subject?.plugin === 'github';

export const formatNextSteps = (
  run: Pick<Run, 'id' | 'workflow' | 'subject' | 'status' | 'reason' | 'waiting'>,
  source?: { plugin: string; repo?: string | undefined },
  flags = '',
  verbs: readonly string[] = []
) => {
  const reason = formatReason(run);
  const issue =
    source?.plugin === 'github' && run.subject.plugin === source.plugin && source.repo
      ? `https://github.com/${source.repo}/issues/${run.subject.id}`
      : undefined;
  const n = run.subject.id;
  return [
    `${run.id} ${run.workflow} #${n} is ${run.status}${reason ? `: ${reason}` : ''}`,
    ...((source && run.subject.plugin !== source.plugin) || (run.waiting && 'why' in run.waiting)
      ? []
      : issue
        ? [reason ? `  Answer at ${issue}` : `  Review the PR linked from ${issue}`]
        : (reason ? [`say ${n} "<answer>"`] : [`merge ${n}`, `review ${n} changes "<why>"`])
            .filter(step => verbs.includes(step.split(' ')[0]!))
            .map(step => `  agi ${step}${flags}`)),
  ];
};
