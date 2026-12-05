# Catalog sources

This folder holds what your catalog entries cite: a capture of a provider's published page (the URL, the date you read it, the figure you quote) or a receipt from a measured call.

The starter's catalog is empty. It names no provider and no model, so the studio has nothing to route to, price or show until you add a real one. An empty catalog is stated by the lock, which pins zero catalog files; it is not a missing catalog.

To add a real model:

1. Save the provider's page under this folder and note its URL and the date you read it.
2. Add an entry to `../catalog/<provider>.json`. Give each fact a `value` and a `source`, or leave it `unknown`.
3. For every fact with a value, add one row to the file's `derivations` that points at the capture, for example `sources/<provider>.json#/models/0/price`.
4. Run `bun scripts/catalog/lock.ts packs/<your-pack>` to recompute the lock. The engine refuses to start on a catalog whose bytes differ from its lock.
