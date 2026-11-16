# Baklot identity

## What it is

The shared dark liquid glass identity for Baklot: its styles, behavior, typefaces, room and door images, marks, wordmarks and email wordmark images. This directory is the source of truth for the identity.

## Rules

Link `identity.css`, then `identity.js`, then the page's own files.

| Need | Use |
|---|---|
| A bar or navigation | `.glass-rail` (`.is-bar` across the window), links in `.rail-links`, the current page with `aria-current="page"` |
| A working surface | `.glass-pane` |
| A reading surface | `.glass-page`, the writer's words in `.read` |
| A dialog | `dialog`, or `.glass-veil` for glass over glass |
| The action that moves the work | `button.lit`; the greenlight is `.go`; housekeeping in a rail is `.quiet` |
| A status | `<span class="stamp" data-status="passed">Passed</span>` (`passed`, `held`, `failed`, `stale`, `waiting_human`, `pending`); `has-edge` on a glass element with `data-status` lights its left edge |
| Ids, digests, codes | `.code`, or `.id` to keep one on one line |
| Footage or a still | `.viewer` with the image as `.frame` |
| A table | `table.ledger`, with `data-label` on cells for narrow screens |
| A figure with its status | `<span class="with-status">$1.0000 <span class="stamp" data-status="failed">Failed</span> Breached</span>`: the figure, the stamp and the word each keep their own box, so a patch never sits inside the figure's line |

Rules the system keeps: nothing brighter than the ceiling behind glass; text only on glass, at least 16px from a pane's edge; coating colours never carry meaning; media never under glass; nothing with opacity, filter, mask, clip-path or will-change wraps glass; leave `::before` and `::after` free on glass elements.

## Approval

The approved identity is at commit `3f5ab2807`.

## Consumers

- `apps/studio/build.ts`
- `site/build.mjs`
- `apps/studio/server/sign-in-mail.ts`
- The mock pages in `docs/plans/identity/`, through relative links to this directory
