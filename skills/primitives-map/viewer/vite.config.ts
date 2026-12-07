import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const modules = resolve(existsSync('studio/node_modules') ? 'studio/node_modules' : 'node_modules');
const libraries = ['react', 'react-dom', '@xyflow/react', 'd3-force'];

export default {
  resolve: {
    alias: {
      ...Object.fromEntries(libraries.map(name => [name, resolve(modules, name)])),
      './primitives.json': resolve('primitives/primitives.json'),
    },
  },
  server: { port: 5199, strictPort: true, host: '127.0.0.1' },
};
