import config from '../../../agentgraph.config.ts';
import { github } from '../../../src/plugins/index.ts';

export default {
  ...config,
  plugins: config.plugins.map(p => (p.name === 'github' ? github({ listen: { port: 5188, host: '0.0.0.0' } }) : p)),
};
