import { spawn } from 'node:child_process';

process.on('SIGTERM', () => {});
spawn('sleep', ['15'], { stdio: ['ignore', 'inherit', 'inherit'] });
await new Promise(() => {});
