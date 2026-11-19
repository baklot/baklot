export const SVG_MARK_LIMIT = 4 * 1024 * 1024;

/** Refuse active content and external resources before an SVG reaches a renderer. */
export function assertSafeSvgMark(bytes: Buffer): void {
  let svg: string;
  try { svg = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error("invalid SVG encoding"); }
  svg = svg.replace(/^\s*<\?xml\s+[^?]*\?>/i, "").replace(/<!--[\s\S]*?-->/g, "");
  // Check character references as CSS sees them without rejecting harmless title text.
  const expanded = svg.replace(/&#(?:x([0-9a-fA-F]+)|([0-9]+));/g, (_match, hex: string | undefined, decimal: string | undefined) => {
    const code = Number.parseInt(hex ?? decimal!, hex === undefined ? 10 : 16);
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : "\0";
  });
  if (!/<svg(?:\s|>)/i.test(svg) ||
    /<!|<\?|<\s*(?:[^\s/>:]+:)?(?:script|style|image|use|foreignObject|text|a|animate\w*|set|feImage)\b|\b(?:href|src|on[a-z]+)\s*=|url\s*\(|\\|\/\*/i.test(svg) ||
    /url\s*\(|\\|\/\*|\0/i.test(expanded) ||
    /&(?!(?:amp|lt|gt|quot|apos|#(?:x[0-9a-fA-F]+|[0-9]+));)/.test(svg)) {
    throw new Error("unsafe SVG mark");
  }
  for (const match of svg.matchAll(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    for (const declaration of (match[1] ?? match[2] ?? "").split(";")) {
      if (!declaration.trim()) continue;
      if (!/^\s*(?:fill|stroke|fill-rule|clip-rule|stroke-width|opacity|fill-opacity|stroke-opacity|stroke-linejoin|stroke-linecap)\s*:\s*[a-z0-9#.,% -]+\s*$/i.test(declaration)) throw new Error("unsafe SVG style");
    }
  }
}
