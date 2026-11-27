import { relative } from 'node:path';

const report = 0.5;
const limit = 0.8;

const findSlowTests = (tests, share) =>
  tests
    .flatMap(t => {
      const duration = t.diagnostic()?.duration;
      const timeout = t.options.timeout;
      return t.result().state === 'passed' && duration && timeout && duration / timeout >= share
        ? [{ name: `${relative(process.cwd(), t.module.moduleId)} > ${t.fullName}`, duration, timeout }]
        : [];
    })
    .toSorted((a, b) => b.duration / b.timeout - a.duration / a.timeout);

export default class SlowTests {
  onTestRunEnd(modules) {
    const slow = findSlowTests(
      modules.flatMap(m => [...m.children.allTests()]),
      report
    );
    if (!slow.length) return;
    console.log(`\nslow tests, at ${report * 100} percent of their timeout or more:`);
    for (const { name, duration, timeout } of slow)
      console.log(`  ${Math.round((duration / timeout) * 100)}% ${Math.round(duration)} of ${timeout} ms: ${name}`);
    if (slow.some(t => t.duration / t.timeout >= limit)) {
      console.log(
        `a test passed at ${limit * 100} percent of its timeout or more; make it faster, split it, or raise its timeout`
      );
      process.exitCode = 1;
    }
  }
}
