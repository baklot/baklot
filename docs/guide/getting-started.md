# Getting started

This page takes you from a fresh clone to the studio path passing on your machine. The path drives the real studio in a headless browser against local fakes, so it spends nothing and sends no request off your machine.

## What you need

- [Bun](https://bun.sh) 1.3 or newer.
- Playwright's Chromium shell, for the path's headless browser: `bunx playwright install --only-shell chromium`.
- macOS or Linux. The full test suite also needs the native media tools CI installs (ffmpeg, ImageMagick, librsvg, Tesseract and others); `.github/actions/linux-native-setup/action.yml` and `.github/actions/macos-native-setup/action.yml` list them. The path below does not.

## Install and link the starter pack

```
bun install
bun run pack:link packs/starter
```

The engine runs one pack at a time. `pack:link` validates the pack's manifest, release and evidence graph, then writes `packages/pipeline/src/hosted/studio/pack-link.ts`, the one file the engine imports the pack through. Until a pack is linked the studio refuses to start. [Packs](packs.md) explains what a pack holds.

## Run the studio path

```
bun run studio:path
```

It builds the studio client, links a temporary copy of the starter with a fictional catalog of models that local fakes answer, starts the local stack with an in-process mail capture, and walks one person through the studio. Your own link is put back when the run ends. A passing run ends like this:

```
STUDIO PATH sign-in: reader@example.com signed in with an emailed code as acct_…
STUDIO PATH passkey: enrolled …
STUDIO PATH starter: studio-… seeded with SAMPLE-SH01, script revision 1, plan revision 1
STUDIO PATH spend: No spending limit set. Nothing can be spent until you set one. on home and production
STUDIO PATH limits: one passkey-confirmed act set the production, pages and change caps
STUDIO PATH ask: Replace "Morning reaches the harbor." with "Daylight reaches the harbor." on script revision 1
STUDIO PATH quote: nothing spent, reserved or sent before Send
STUDIO PATH preview: status proposed, 1 operation, no refusal, decision open
STUDIO PATH accept: script revision 2, origin change_request, …
STUDIO PATH plan instruments: plan revision 2: basic-plan-schema passed
STUDIO PATH screens: 13 section 7 passed on 11 screens at 5 viewports
STUDIO PATH reload: durable after a new browser context and a second server instance
STUDIO PATH network: 0 non-loopback requests
STUDIO PATH OK
```

In order, the path:

1. Signs in with a code mailed to a local capture, then enrols a passkey.
2. Creates a production and opens the starter's fictional brief, "Harbor at dawn".
3. Shows that nothing can be spent before a spending limit exists, then sets the limits in one passkey-confirmed step.
4. Asks for a change to one line of the script in plain words, gets a quote, and checks that nothing was spent or sent before Send.
5. Previews the proposed change, accepts it, and gets a new script revision that records where it came from.
6. Runs the starter's plan instrument on the new plan revision.
7. Measures every screen it visited at five viewport sizes.
8. Reloads in a new browser against a second server instance to prove the state was stored, not held in memory.

`bun run studio:path --miss=enrollment` runs the same path with a passkey enrolment that skips user verification. The studio refuses it (`STUDIO PATH passkey: refused invalid_registration`) and the command exits 1.

## Check your changes

These are the checks CI runs on every pull request.

```
bunx tsc -p tsconfig.json                       type check
bun scripts/ci/public-boundary.ts               nothing private is tracked or imported
bun packs/starter/release.ts --check            the starter's release pins match its files
BACKLOT_TEST_STARTER=1 bun scripts/run-deterministic-tests.ts packages/pipeline/test/studio/pack-seam.test.ts packs/starter/test
bun run test                                    the full deterministic suite (needs the native tools)
```

## Where to go next

- [Stations and gates](stations-and-gates.md): how work moves through a production and what stops it.
- [Packs](packs.md): what a pack is, and how to write your own from the starter.
- [The catalog](catalog.md): how a pack names the providers and models the studio may call.
