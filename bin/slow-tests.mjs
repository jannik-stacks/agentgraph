import { relative } from 'node:path';

const report = 0.5;
const limit = 0.8;

export default class SlowTests {
  onTestRunEnd(modules) {
    const slow = modules
      .flatMap(m => [...m.children.allTests()])
      .flatMap(t => {
        const ms = t.diagnostic()?.duration ?? 0;
        const share = ms / (t.options.timeout || Infinity);
        const name = `${relative(process.cwd(), t.module.moduleId)} > ${t.fullName}`;
        return t.result().state === 'passed' && share >= report
          ? [{ share, line: `  ${Math.round(share * 100)}% ${Math.round(ms)} of ${t.options.timeout} ms: ${name}` }]
          : [];
      })
      .toSorted((a, b) => b.share - a.share);
    if (!slow.length) return;
    console.log(
      `\nslow tests, at ${report * 100} percent of their timeout or more:\n${slow.map(t => t.line).join('\n')}`
    );
    if (slow[0].share < limit) return;
    console.log(
      `a test passed at ${limit * 100} percent of its timeout or more; make it faster, split it, or raise its timeout`
    );
    process.exitCode = 1;
  }
}
