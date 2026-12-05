# Catalog files

This pack ships no provider. Its catalog is empty on purpose: the lock one folder up pins zero catalog files, and the engine offers no model, route or price from it.

To add a real provider, put `<provider>.json` here, add its sources under `../sources/`, and run `bun scripts/catalog/lock.ts packs/<your-pack>`. See `../sources/README.md`.
