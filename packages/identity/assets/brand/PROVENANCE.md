# Baklot gate frame: provenance

The mark `scripts/studio-migrations/propose-brand-mark.ts` proposes into the client layer, as its default. The owner can change it on the brand page.

- `baklot-gate-frame.svg`: the frame path of `../gate.svg` alone, in the one colour Cream `#F1ECE2`. The tile, the lens coating gradient and the title are left out. The path is copied unchanged, and the viewBox is cropped to its bounds (`1947 -496 648 496`). It has no gradient, no `url(` reference and no other colour.
- `baklot-gate-frame.png`: the SVG rendered with `rsvg-convert -w 1296 -b transparent baklot-gate-frame.svg -o baklot-gate-frame.png`. It is 1296 by 992 pixels: Cream on transparency, with the opening in the middle transparent. It is meant to sit on Ink `#0B0D11`.
- `baklot-brand.json`: the brand document without the two digests. The script adds the SVG and PNG digests and proposes the result. Its palette names Cream and Ink, and the mark's `colour` is `Cream`.
