import { readFileSync } from 'node:fs';
// Invoked only by the image canary, never by an HTTP route.
const mode = process.argv[2];
const limits = readFileSync('/proc/self/limits', 'utf8');
process.stdout.write(`READY\n${limits}\n`, () => {
 if (mode === 'cpu') { while (true) { } }
 if (mode === 'memory') {
  const blocks = [];
  try { while (true) blocks.push(Buffer.alloc(8 * 1024 * 1024, 1)); }
  catch (error) { if (!(error instanceof RangeError) && error?.code !== 'ENOMEM') throw error; process.stdout.write('MEMORY_LIMIT\n', () => process.exit(73)); }
  return;
 }
 if (mode === 'wall') { setInterval(() => { }, 1000); return; }
 if (mode === 'output') { setInterval(() => process.stdout.write(Buffer.alloc(4096, 65)), 0); return; }
 process.exitCode = 2;
});
