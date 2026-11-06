import { SAXParser } from 'parse5-sax-parser';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';

export async function extractHtml(html, maxTextBytes, signal) {
 const parser = new SAXParser(), pieces = [], stack = [];
 const ignored = new Set(['head', 'script', 'style', 'noscript', 'template', 'iframe', 'object', 'embed', 'svg', 'canvas', 'form']);
 const blocks = new Set(['p', 'div', 'section', 'article', 'main', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'br', 'tr']);
 const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
 // parse5 checks duplicate attributes while assembling a start tag. Bound the
 // in-progress lexical token before passing any chunk to the tokenizer, so a
 // single unterminated or attribute-dense tag cannot cause quadratic work.
 let inTag = false, quote = '', tagLength = 0, markers = 0, spaceRun = false;
 const guardMarkup = chunk => {
  for (const character of chunk) {
   if (!inTag) {
    if (character === '<') { inTag = true; quote = ''; tagLength = 1; markers = 0; spaceRun = false; }
    continue;
   }
   if (++tagLength > 2048) throw new Error('document markup token too large');
   if (quote) { if (character === quote) quote = ''; continue; }
   if (character === '"' || character === "'") { quote = character; spaceRun = false; continue; }
   if (character === '>') { inTag = false; continue; }
   if (character === '=') { if (++markers > 128) throw new Error('document attribute budget exceeded'); spaceRun = false; continue; }
   if (/\s/.test(character)) { if (!spaceRun && ++markers > 128) throw new Error('document attribute budget exceeded'); spaceRun = true; }
   else spaceRun = false;
  }
 };
 let events = 0, size = 0;
 const count = () => { if (++events > 200_000) throw new Error('document structure too large'); };
 const add = value => { size += Buffer.byteLength(value); if (size > maxTextBytes) throw new Error('document extracted text size refused'); pieces.push(value); };
 parser.on('startTag', token => {
  count();
  const hidden = (stack.length > 0 && stack[stack.length - 1].hidden) || ignored.has(token.tagName) || token.attrs.some(a => a.name === 'hidden' || (a.name === 'aria-hidden' && a.value.toLowerCase() === 'true'));
  if (!hidden && blocks.has(token.tagName)) add('\n');
  if (!voidTags.has(token.tagName)) {
   if (stack.length >= 256) throw new Error('document nesting too deep');
   stack.push({ tag: token.tagName, hidden });
  }
 });
 parser.on('endTag', token => {
  count();
  let index = stack.length - 1;
  while (index >= 0 && stack[index].tag !== token.tagName) index--;
  if (index < 0) return;
  const hidden = stack[index].hidden;
  stack.length = index;
  if (!hidden && blocks.has(token.tagName)) add('\n');
 });
 parser.on('text', token => { count(); if (!stack.length || !stack[stack.length - 1].hidden) add(token.text); });
 parser.on('comment', count);
 parser.on('doctype', count);
 try {
  for (let offset = 0; offset < html.length;) {
   signal.throwIfAborted();
   let end = Math.min(offset + 16_384, html.length);
   if (end < html.length && /[\uD800-\uDBFF]/.test(html[end - 1])) end--;
   const chunk = html.slice(offset, end);
   guardMarkup(chunk);
   if (!parser.write(chunk)) await once(parser, 'drain', { signal });
   offset = end;
   await new Promise(resolve => setImmediate(resolve));
  }
  parser.end();
  await finished(parser, { readable: false, signal });
 } catch (error) { parser.destroy(); throw error; }
 return pieces.join('').replace(/[\t\f\r ]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
