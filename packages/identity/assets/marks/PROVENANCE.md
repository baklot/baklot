# The Bushido Collective seal

`bushido-seal.svg` is The Bushido Collective's own seal: its crest inside the inscription FORGED BY THE BUSHIDO COLLECTIVE, the Collective's maker's mark for the sites and products it builds. It is not traced or redrawn.

- Source: `public/images/brand/tbc-seal.svg` in TheBushidoCollective/website, Jason's artwork in its legibility revision (commit `b94c2488a084`, 6 July 2026), served at https://withbushido.ai/images/brand/tbc-seal.svg. Fetched 17 November 2026. The repository file and the served file are byte-identical, sha256 `1769e82efb5e2b7dbf7378c0b13b6d794d52e090b2de455c0c3cf0defea4926a`.
- Changed for use here, and nothing else: the link the source wraps around the artwork (to the Collective's site, for footers) is removed; the fill is black instead of `currentColor`; the inline `style` attributes are the same rules as presentation attributes, since the studio serves every file under `default-src 'self'`; the title reads "The Bushido Collective seal". Every path and transform is the source's, unedited.
- Proof that it is theirs: rendered with `rsvg-convert` at 44, 56, 88 and 528px, this file and the source differ in 0 pixels.
- identity.css uses it as a mask (section 12): the frost, the glint and the coating are the identity's; the shape is the Collective's.
- If the Collective revises its seal, replace this file with the new source, make the same changes, and render both again to confirm no pixel differs.

The other marks here (`failed`, `held`, `passed`, `pending`, `select`, `stale`, `waiting`) are the identity's own status and control marks.
