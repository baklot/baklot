import { extractHtml } from './document-parser.mjs';

const maxInput = Number(process.argv[2]), maxText = Number(process.argv[3]);
if (!Number.isSafeInteger(maxInput) || maxInput < 1 || maxInput > 16 * 1024 * 1024 || !Number.isSafeInteger(maxText) || maxText < 1 || maxText > 16 * 1024 * 1024) process.exit(2);
try {
 const chunks = []; let size = 0;
 for await (const chunk of process.stdin) { size += chunk.length; if (size > maxInput) throw new Error('input limit'); chunks.push(chunk); }
 const decoded = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
 const text = await extractHtml(decoded, maxText, new AbortController().signal);
 const output = Buffer.from(text, 'utf8');
 if (!output.length || output.length > maxText) throw new Error('output limit');
 process.stdout.write(output);
} catch { process.exitCode = 1; }
