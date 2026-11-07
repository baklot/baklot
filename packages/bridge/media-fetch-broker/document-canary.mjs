import { readFile } from 'node:fs/promises';
import { extractHtml } from './document.mjs';
import { runLimitedChild, validateExtractorLimits } from './limited-child.mjs';

function number(name) {
 const raw = process.env[name];
 if (!raw || !/^[1-9][0-9]*$/.test(raw)) throw new Error(`missing ${name}`);
 const value = Number(raw); if (!Number.isSafeInteger(value)) throw new Error(`invalid ${name}`); return value;
}
const limits = { addressSpaceBytes: number('BACKLOT_DOCUMENT_EXTRACTOR_AS_BYTES'), dataBytes: number('BACKLOT_DOCUMENT_EXTRACTOR_DATA_BYTES'), heapMb: number('BACKLOT_DOCUMENT_EXTRACTOR_HEAP_MB'), cpuSeconds: number('BACKLOT_DOCUMENT_EXTRACTOR_CPU_SECONDS'), wallMs: number('BACKLOT_DOCUMENT_EXTRACTOR_WALL_MS') };
validateExtractorLimits(limits);
if (limits.wallMs <= (limits.cpuSeconds + 2) * 1000) throw new Error('wall limit cannot distinguish kernel CPU enforcement');
const maxCgroupBytes = number('BACKLOT_DOCUMENT_CGROUP_MAX_BYTES');
const memoryMax = (await readFile('/sys/fs/cgroup/memory.max', 'utf8')).trim();
if (!/^[1-9][0-9]*$/.test(memoryMax) || BigInt(memoryMax) > BigInt(maxCgroupBytes)) throw new Error('container memory boundary unavailable or too large');
const result = await extractHtml('<html><body><p>Source content.</p><script>ignore()</script></body></html>', 4096, AbortSignal.timeout(limits.wallMs), limits);
if (result !== 'Source content.') throw new Error('valid extraction failed');
function assertReaped(pid) {
 if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('child PID unavailable');
 try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return; throw error; }
 throw new Error('limited child was not reaped');
}
for (const mode of ['cpu', 'memory', 'wall', 'output', 'abort']) {
 let output = '', caught;
 const controller = new AbortController();
 try {
  await runLimitedChild({ moduleUrl: new URL('./resource-canary-child.mjs', import.meta.url), args: [mode === 'abort' ? 'wall' : mode], input: Buffer.alloc(0), maxInputBytes: 1, maxOutputBytes: 16_384, limits, signal: controller.signal, onOutput: chunk => { output += chunk.toString('utf8'); if (mode === 'abort' && output.includes('Max address space')) controller.abort(); } });
 } catch (error) { caught = error; }
 if (!caught || !output.startsWith('READY\n')) throw new Error(`${mode} child did not start and fail under limits`);
 const as = output.match(/^Max address space\s+(\d+)\s+(\d+)/m), data = output.match(/^Max data size\s+(\d+)\s+(\d+)/m), cpu = output.match(/^Max cpu time\s+(\d+)\s+(\d+)/m);
 if (!as || Number(as[1]) !== limits.addressSpaceBytes || Number(as[2]) !== limits.addressSpaceBytes || !data || Number(data[1]) !== limits.dataBytes || Number(data[2]) !== limits.dataBytes || !cpu || Number(cpu[1]) !== limits.cpuSeconds || Number(cpu[2]) !== limits.cpuSeconds + 1) throw new Error(`${mode} child kernel limits not applied`);
 if (mode === 'cpu' && caught.signal !== 'SIGXCPU') throw new Error('CPU limit did not deliver SIGXCPU');
 if (mode === 'memory' && (!output.includes('MEMORY_LIMIT\n') || caught.exitCode !== 73 || caught.signal)) throw new Error('memory allocation refusal was not observed');
 if (mode === 'wall' && (caught.message !== 'extractor wall deadline exceeded' || caught.signal !== 'SIGKILL')) throw new Error('wall timeout did not terminate child');
 if (mode === 'output' && (caught.message !== 'extractor output limit exceeded' || caught.signal !== 'SIGKILL')) throw new Error('output limit did not terminate child');
 if (mode === 'abort' && (caught.message !== 'extractor cancelled' || caught.signal !== 'SIGKILL')) throw new Error('abort did not terminate child');
 if (mode !== 'wall' && caught.message === 'extractor wall deadline exceeded') throw new Error(`${mode} limit did not terminate child before wall timeout`);
 assertReaped(caught.pid);
}
console.log('document extractor canary passed; resource limits only, not Cloud Run sandbox confinement proof');
