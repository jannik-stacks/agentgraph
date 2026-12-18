import { github } from '@jannik-stacks/agi/trackers';

const fake = process.env.AGENTGRAPH_TEST_GITHUB!;
const real = globalThis.fetch;
globalThis.fetch = (input, init) => real(String(input).replace('https://api.github.com', fake), init);

export default github({ listen: { port: Number(process.env.AGENTGRAPH_TEST_LISTEN) }, debounce: 0 });
