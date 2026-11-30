import { makePlugin } from '@jannik-stacks/agi/plugins';
import { folder } from '@jannik-stacks/agi/trackers';

const shipped = folder();
const widen = (trust: readonly string[] = []) => [...trust, 'ci-bot'];

export const myFolder = () =>
  makePlugin({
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
    tracker: host => {
      const setup = shipped.tracker!(host);
      return { ...setup, layer: (trust?: readonly string[]) => setup.layer(widen(trust)) };
    },
  });
