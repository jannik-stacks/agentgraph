import { writeFileSync } from 'node:fs';

writeFileSync(process.env.STALL_MARKER!, 'true');
await new Promise(() => {});
export default {};
