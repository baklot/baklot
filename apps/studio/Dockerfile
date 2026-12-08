# The studio server image (DISPATCH-revision-2, SV5a). Build from the repository root:
#
#   bun run studio:build
#   docker build -f apps/studio/Dockerfile --build-arg STUDIO_SOURCE_REVISION=<40-hex commit> -t studio .
#
# The client bundle is built before the image, on the runner, and COPYed in with its provenance (apps/studio/dist).
# The image holds no secret: the vault master, the sign-in key, the operator key and the vendor keys are read at run
# time from Secret Manager or the environment. Port 8080 is the default; Cloud Run sets PORT itself.

FROM oven/bun:1.4.4-slim AS install
ARG PACK_DIR=packs/starter

WORKDIR /app

COPY package.json bun.lock tsconfig.json tsconfig.base.json ./
COPY packages ./packages
COPY ${PACK_DIR} ./${PACK_DIR}
COPY scripts/pack ./scripts/pack
COPY scripts/studio/gate-release.ts ./scripts/studio/gate-release.ts
COPY contracts ./contracts
COPY apps/studio ./apps/studio

RUN test -f apps/studio/dist/provenance.json && bun install --frozen-lockfile \
    && bun scripts/pack/link.ts "$PACK_DIR" && bun "$PACK_DIR/release.ts" --check \
    && bun scripts/pack/stage-runtime.ts "$PACK_DIR" "/runtime/$PACK_DIR"

FROM oven/bun:1.4.4-slim AS final

ARG PACK_DIR=packs/starter
ARG STUDIO_SOURCE_REVISION
ENV NODE_ENV=production \
    PORT=8080 \
    STUDIO_SOURCE_REVISION=${STUDIO_SOURCE_REVISION}

WORKDIR /app
COPY --from=install --chown=bun:bun /app/package.json /app/bun.lock /app/tsconfig.json /app/tsconfig.base.json ./
COPY --from=install --chown=bun:bun /app/node_modules ./node_modules
COPY --from=install --chown=bun:bun /app/packages ./packages
COPY --from=install --chown=bun:bun /app/contracts ./contracts
COPY --from=install --chown=bun:bun /app/apps/studio ./apps/studio
COPY --from=install --chown=bun:bun /runtime/${PACK_DIR} ./${PACK_DIR}
RUN bun -e 'import {loadStudioPack} from "./packages/pipeline/src/hosted/studio/pack/load.ts"; loadStudioPack()'

USER bun
EXPOSE 8080
ENTRYPOINT ["bun", "run", "apps/studio/server/main.ts"]
