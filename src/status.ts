import type { Run } from './record.ts';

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
