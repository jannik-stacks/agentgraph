import { makePlugin } from '@jannik-stacks/agi/plugins';
import { folder } from '@jannik-stacks/agi/trackers';

const shipped = folder();
const widen = (trust: readonly string[] = []) => [...trust, 'ci-bot'];

export const myFolder = () => ({
  on: shipped.on,
  ...makePlugin({
    name: 'my-folder',
    watch: shipped.watch!,
    handles: Object.fromEntries(
      Object.entries(shipped.handles ?? {}).map(([request, { digest, hook }]) => [
        request,
        {
          digest,
          hook: (payload, host) =>
            hook(payload, {
              ...host,
              ...(host.tracker && { tracker: { ...host.tracker, trust: widen(host.tracker.trust) } }),
            }),
        },
      ])
    ),
  }),
});
