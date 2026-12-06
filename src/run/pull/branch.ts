import { findBranchPull, type Issue, readIssueNumber } from '../../event.ts';
import { type Workflow, formatTemplate } from '../../workflow.ts';
import type { RunRecord } from '../../types.ts';

export const formatRunBranch = (
  w: Pick<Workflow, 'branch'> | undefined,
  run: Pick<RunRecord, 'subject' | 'checkout'>,
  issues: Issue[] = [],
  n = run.subject && readIssueNumber(run.subject)
) =>
  run.checkout?.branch ??
  (w?.branch === undefined || n === undefined
    ? undefined
    : formatTemplate(w.branch, issues.find(t => t.number === n) ?? { number: n }));

export const findRunPull = (
  w: Pick<Workflow, 'branch'> | undefined,
  run: Pick<RunRecord, 'subject' | 'checkout'>,
  issues: Issue[],
  n?: number
) => w && findBranchPull(issues, formatRunBranch(w, run, issues, n));
