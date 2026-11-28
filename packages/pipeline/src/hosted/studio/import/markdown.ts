/**
 * A deterministic reader of Markdown into the stored blocks an imported record shows (L-K 4.7). It reads only what the
 * repository's plans use: `#` to `###` headings, paragraphs and `-` lists. Anything else, a table row or a numbered line
 * or a deeper heading, is read as paragraph text, so no word of the source is dropped and nothing is interpreted.
 */
import type { StoredBlock } from "../../../../../core/src/studio/imported-production.ts";

const HEADING = /^(#{1,3})[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const LIST_ITEM = /^[ \t]*-[ \t]+(.+?)[ \t]*$/;

export function markdownBlocks(markdown: string): StoredBlock[] {
  const blocks: StoredBlock[] = [];
  let paragraph: string[] = [];
  let items: string[] = [];
  const endParagraph = (): void => {
    if (paragraph.length > 0) blocks.push({ type: "read", text: paragraph.join(" ") });
    paragraph = [];
  };
  const endList = (): void => {
    if (items.length > 0) blocks.push({ type: "list", items });
    items = [];
  };
  for (const raw of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trimEnd();
    if (line.trim() === "") {
      endParagraph();
      endList();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      endParagraph();
      endList();
      blocks.push({ type: "heading", text: heading[2]! });
      continue;
    }
    const item = LIST_ITEM.exec(line);
    if (item !== null) {
      endParagraph();
      items.push(item[1]!);
      continue;
    }
    // A line that continues the last list item is indented under it; any other text ends the list.
    if (items.length > 0 && /^[ \t]+\S/.test(line)) {
      items[items.length - 1] = `${items[items.length - 1]} ${line.trim()}`;
      continue;
    }
    endList();
    paragraph.push(line.trim());
  }
  endParagraph();
  endList();
  return blocks;
}
