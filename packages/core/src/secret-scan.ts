/**
 * Check an untrusted provider response before retaining it or using its fields.
 * JSON strings and property names are decoded, including JSON nested inside a
 * string such as KIE's resultJson. Escaped text in malformed bodies is also
 * checked. A scan that would exceed its work budget fails closed.
 */
import { Buffer } from "node:buffer";
const ESCAPE_CHARACTERS: Readonly<Record<string, string>> = {
  '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t",
};

function hasEscapedCredential(value: string, credential: string): boolean {
  let decoded = value;
  let budget = Math.max(4096, value.length * 8);
  while (decoded.includes("\\")) {
    budget -= decoded.length;
    if (budget < 0) return true;
    const next = decoded.replace(/\\(?:u[0-9a-fA-F]{4}|["\\/bfnrt])/g, (match) =>
      match[1] === "u" ? String.fromCharCode(Number.parseInt(match.slice(2), 16)) : ESCAPE_CHARACTERS[match[1]!]!,
    );
    if (next === decoded) return false;
    if (next.includes(credential)) return true;
    decoded = next;
  }
  return false;
}

function hasUrlEncodedCredential(value: string, credential: string): boolean {
  if (!/^https?:\/\//i.test(value) || !value.includes("%")) return false;
  let decoded = value;
  for (let pass = 0; pass < 8; pass += 1) {
    let next: string;
    try { next = decodeURIComponent(decoded); } catch { return true; }
    if (next.includes(credential)) return true;
    if (next === decoded || !next.includes("%")) return false;
    decoded = next;
  }
  return true;
}

export function responseContainsCredential(body: string | Uint8Array, credential: string): boolean {
  if (!credential) return true;
  const escaped = JSON.stringify(credential).slice(1, -1);
  let text: string;
  if (typeof body === "string") {
    text = body;
    if (text.includes(credential) || text.includes(escaped) || hasEscapedCredential(text, credential) || hasUrlEncodedCredential(text, credential)) return true;
  } else {
    // Media bytes may be large. Search without copying or decoding binary media.
    const bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    if (bytes.includes(credential) || bytes.includes(escaped)) return true;
    let index = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    while (index < bytes.length && (bytes[index] === 0x20 || bytes[index] === 0x0a || bytes[index] === 0x0d || bytes[index] === 0x09)) index += 1;
    if (bytes[index] !== 0x7b && bytes[index] !== 0x5b && bytes[index] !== 0x22) {
      // Non-JSON media stays binary; inspect short textual error bodies for escapes.
      if (bytes.length > 1024 * 1024 || !bytes.includes(0x5c)) return false;
      return hasEscapedCredential(new TextDecoder().decode(body), credential);
    }
    // A suspicious, oversized JSON-shaped body cannot be safely inspected.
    if (bytes.length > 1024 * 1024) return true;
    text = new TextDecoder().decode(body);
    if (hasEscapedCredential(text, credential)) return true;
  }

  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return false; }
  const stack: unknown[] = [parsed];
  let budget = Math.max(4096, text.length * 8);
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value === "string") {
      budget -= value.length;
      if (budget < 0) return true;
      if (value.includes(credential) || value.includes(escaped) || hasEscapedCredential(value, credential) || hasUrlEncodedCredential(value, credential)) return true;
      const candidate = value.trimStart();
      if (candidate.startsWith("{") || candidate.startsWith("[") || candidate.startsWith('"')) {
        budget -= candidate.length;
        if (budget < 0) return true;
        try { stack.push(JSON.parse(candidate)); } catch { /* Ordinary strings need not contain JSON. */ }
      }
    } else if (Array.isArray(value)) {
      for (const item of value) stack.push(item);
    } else if (value !== null && typeof value === "object") {
      for (const [name, item] of Object.entries(value)) {
        stack.push(name, item);
      }
    }
  }
  return false;
}
