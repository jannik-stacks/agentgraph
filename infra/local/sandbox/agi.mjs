import { runFile } from './file.ts';
import { runTool } from './tool.ts';

try {
  const [verb, ...args] = process.argv.slice(2);
  if (verb === 'file') console.log(await runFile(args));
  else if (verb === 'tool') console.log(await runTool(args));
  else throw new Error("usage: agi file put <path> | agi tool <name> '<json>'");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
