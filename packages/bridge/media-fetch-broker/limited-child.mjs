import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export class LimitedChildError extends Error {
 constructor(reason, pid, exitCode = null, signal = null) { super(reason); this.name = 'LimitedChildError'; this.pid = pid; this.exitCode = exitCode; this.signal = signal; }
}
export function validateExtractorLimits(limits) {
 if (!limits || !Number.isSafeInteger(limits.addressSpaceBytes) || limits.addressSpaceBytes < 268_435_456 || limits.addressSpaceBytes > 17_179_869_184 || !Number.isSafeInteger(limits.dataBytes) || limits.dataBytes < 33_554_432 || limits.dataBytes > 2_147_483_648 || limits.dataBytes > limits.addressSpaceBytes || !Number.isSafeInteger(limits.heapMb) || limits.heapMb < 16 || limits.heapMb > 512 || limits.heapMb * 1_048_576 > limits.dataBytes || !Number.isSafeInteger(limits.cpuSeconds) || limits.cpuSeconds < 1 || limits.cpuSeconds > 30 || !Number.isSafeInteger(limits.wallMs) || limits.wallMs < 100 || limits.wallMs > 60_000) throw new LimitedChildError('extractor limits invalid');
}
/** Linux prlimit execs the exact child PID. Both soft/hard kernel resource
 * limits are set; wall expiry kills and reaps that PID before returning. */
export async function runLimitedChild({ moduleUrl, args = [], input = Buffer.alloc(0), maxInputBytes, maxOutputBytes, limits, signal, onOutput }) {
 validateExtractorLimits(limits);
 if (process.platform !== 'linux' || !(input instanceof Uint8Array) || !Number.isSafeInteger(maxInputBytes) || maxInputBytes < 1 || input.byteLength > maxInputBytes || !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || !Array.isArray(args) || args.some(value => typeof value !== 'string' || value.length > 200)) throw new LimitedChildError('extractor limits invalid');
 signal?.throwIfAborted();
 const child = spawn('/usr/bin/prlimit', [`--as=${limits.addressSpaceBytes}:${limits.addressSpaceBytes}`, `--data=${limits.dataBytes}:${limits.dataBytes}`, `--cpu=${limits.cpuSeconds}:${limits.cpuSeconds + 1}`, '--', process.execPath, `--max-old-space-size=${limits.heapMb}`, '--disallow-code-generation-from-strings', fileURLToPath(moduleUrl), ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', NODE_ENV: 'production' } });
 const pid = child.pid; let failure = null, count = 0;
 const chunks = [];
 const stop = reason => { if (!failure) failure = reason; if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); };
 const onAbort = () => stop('extractor cancelled');
 signal?.addEventListener('abort', onAbort, { once: true });
 if (signal?.aborted) onAbort();
 const timer = setTimeout(() => stop('extractor wall deadline exceeded'), limits.wallMs);
 child.once('error', () => { failure ??= 'extractor spawn failed'; });
 child.stdin.on('error', () => { });
 child.stderr.on('data', () => { });
 child.stdout.on('data', chunk => { count += chunk.length; if (count > maxOutputBytes) { stop('extractor output limit exceeded'); return; } try { if (onOutput) onOutput(chunk); } catch { stop('extractor output observer failed'); return; } chunks.push(Buffer.from(chunk)); });
 const closed = new Promise(resolve => child.once('close', (code, processSignal) => resolve({ code, processSignal })));
 child.stdin.end(input);
 const result = await closed;
 clearTimeout(timer); signal?.removeEventListener('abort', onAbort);
 if (failure || result.code !== 0 || result.processSignal || count < 1) throw new LimitedChildError(failure ?? 'extractor process failed', pid, result.code, result.processSignal);
 return { bytes: Buffer.concat(chunks, count), pid };
}
