# The studio server image (DISPATCH-revision-2, SV5a). Build from the repository root:
#
#   bun run studio:build
#   docker build -f apps/studio/Dockerfile --build-arg STUDIO_SOURCE_REVISION=<40-hex commit> -t studio .
#
# The client bundle is built before the image, on the runner, and COPYed in with its provenance (apps/studio/dist).
# The image holds no secret: the vault master, the sign-in key, the operator key and the vendor keys are read at run
# time from Secret Manager or the environment. Port 8080 is the default; Cloud Run sets PORT itself.

FROM oven/bun:1.4.4-slim AS install

WORKDIR /app

COPY package.json bun.lock tsconfig.json tsconfig.base.json ./
COPY packages ./packages
COPY packs/starter ./packs/starter
COPY contracts ./contracts
COPY apps/studio ./apps/studio

RUN test -f apps/studio/dist/provenance.json && bun install --frozen-lockfile

FROM oven/bun:1.4.4-slim AS final

ARG STUDIO_SOURCE_REVISION
ENV NODE_ENV=production \
    PORT=8080 \
    STUDIO_SOURCE_REVISION=${STUDIO_SOURCE_REVISION}

WORKDIR /app
COPY --from=install --chown=bun:bun /app /app

USER bun
EXPOSE 8080
ENTRYPOINT ["bun", "run", "apps/studio/server/main.ts"]
