# The catalog

A pack's catalog says which providers and models the studio may call, what each one can do, and what it costs. The engine reads it when it starts and refuses to start if it does not match the pack's lock.

## Where it lives

```
packs/<id>/catalog/
  catalog/<provider>.json    one file per provider: entries, derivations, findings, withheld rows, units
  catalog-lock.json          the lock over everything in this folder
  sources/                   captures of the pages the entries cite
  ...                        anything else your catalog cites or your generator reads
```

`pack.json` lists `catalog/catalog-lock.json` and `catalog/catalog/**` in `runtime`, so the loader finds them in the deployed image. Sources and generators stay out of the image.

The schemas are in `contracts/catalog/`: `catalog-file.schema.json` for a provider file, `entry.schema.json` for one entry and `catalog-lock.schema.json` for the lock. Each schema has a folder of valid and invalid examples beside it.

## What a fact is

Every fact an entry carries is a sourced value or unknown. A sourced fact has a `value` and a `source` (a provider document, a provider API response, a measurement, or an owner decision). A fact with no source is `{ "unknown": true }`. The engine routes nothing on an unknown fact.

Each fact with a value has exactly one row in the file's `derivations`, keyed by the entry's model:

```json
{ "fact": "/quoteRate", "from": ["sources/acme.json#/models/0/price"] }
```

`fact` is a JSON pointer into the entry. `from` names where the value came from, as a path and a JSON pointer inside it. A fact that has no value but deserves an explanation gets a row in `findings`. A model you looked at and chose not to list goes in `withheld`, with a reason.

## Add an entry

1. Save the provider's published page under `sources/` and note its URL and the date you read it.
2. Add the entry to `catalog/<provider>.json`. Give each fact a `value` and `source`, or leave it unknown.
3. Add the derivation rows.
4. Recompute the entry's `revision`: the `hostedContentDigest` of the entry without its `revision` field.
5. Lock the catalog (below).

You can write the files by hand, or write a generator that builds them. A generator writes the provider files and nothing else. If you keep it in the catalog folder, the lock pins it as an input like any other file there.

## Lock it

```
bun scripts/catalog/lock.ts packs/<id>            writes packs/<id>/catalog/catalog-lock.json
bun scripts/catalog/lock.ts packs/<id> --check    exits 1 when the lock differs from the catalog
```

The tool refuses a catalog that does not verify: a file that fails its schema mirror, an entry whose revision does not recompute, or a fact with a value and no single derivation. It then pins:

- `schemas`: the two catalog schemas, by repository path;
- `inputs`: every other file in the catalog folder, by path inside it;
- `files`: each `catalog/<provider>.json`;

and records the catalog revision, a digest over every entry's provider, model and revision. Change any byte in the folder and the lock is stale until you run the tool again.

## Adding a provider

A catalog entry describes a provider. It does not call one. A model the engine can call needs an adapter and a route in the engine. A pack can list a provider the engine has no adapter for, and the engine will never route to it.
