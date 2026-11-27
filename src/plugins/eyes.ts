import type { Event } from '../event.ts';
import { makePlugin } from '../plugin.ts';

const makeReaction = (m: Event) =>
  m.kind === 'label' || m.kind === 'column' || (m.kind === 'comment' && m.comment?.id)
    ? {
        kind: 'react' as const,
        ...(m.comment && {
          comment: m.comment.id,
          ...(m.comment.path !== undefined && { review: true }),
        }),
      }
    : undefined;

export const eyes = () =>
  makePlugin({
    name: 'eyes',
    on: {
      delivery: async ({ events }, { write }) => {
        const reactions = [];
        for (const m of events) {
          const react = makeReaction(m);
          if (!react || !(await write(m.issue, react)).ok) continue;
          const { kind: _kind, ...target } = react;
          reactions.push({ issue: m.issue, ...target });
        }
        return reactions.length ? { meta: { reactions } } : undefined;
      },
    },
  });

export default eyes;
