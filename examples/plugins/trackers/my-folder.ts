import { makePlugin } from '@jannik-stacks/agi/plugins';
import { folder } from '@jannik-stacks/agi/trackers';

const shipped = folder();

export const myFolder = () =>
  makePlugin({
    name: 'my-folder',
    watch: shipped.watch!,
    tracker: host => {
      const setup = shipped.tracker!(host);
      return { ...setup, layer: (trust: readonly string[] = []) => setup.layer([...trust, 'ci-bot']) };
    },
  });
