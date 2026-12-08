# Dedicated unprivileged Remotion assembly runner.
# Holds no service account keys, cloud credentials, or access to Secret Manager/Firestore.
# All inputs are strictly authorized by content digest and passed explicitly.
FROM oven/bun:1.4.4-slim AS dependencies
ARG PACK_DIR=packs/starter
WORKDIR /app
COPY package.json bun.lock tsconfig.json tsconfig.base.json ./
COPY packages ./packages
COPY contracts ./contracts
COPY ${PACK_DIR} ./${PACK_DIR}
COPY scripts/pack ./scripts/pack
COPY scripts/studio/gate-release.ts ./scripts/studio/gate-release.ts
RUN bun install --frozen-lockfile \
    && bun scripts/pack/link.ts "$PACK_DIR" && bun "$PACK_DIR/release.ts" --check \
    && bun scripts/pack/stage-runtime.ts "$PACK_DIR" "/runtime/$PACK_DIR"

FROM oven/bun:1.4.4-slim AS assembler-root
ARG PACK_DIR=packs/starter

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg=7:7.1.5-0+deb13u1 \
    curl \
    ca-certificates \
    fonts-liberation \
    libasound2 \
    libatk-bridge2.0-0 \
    libatk1.0-0 \
    libcairo2 \
    libcups2 \
    libdbus-1-3 \
    libexpat1 \
    libfontconfig1 \
    libgbm1 \
    libglib2.0-0 \
    libgtk-3-0 \
    libnspr4 \
    libnss3 \
    libpango-1.0-0 \
    libpangocairo-1.0-0 \
    libx11-6 \
    libx11-xcb1 \
    libxcb1 \
    libxcomposite1 \
    libxcursor1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxi6 \
    libxrandr2 \
    libxrender1 \
    libxss1 \
    libxtst6 \
    libdrm2 \
    libxkbcommon0 \
    && rm -rf /var/lib/apt/lists/*
RUN ffmpeg -hide_banner -filters | grep -q ' drawtext '
RUN mkdir /workspace && chown 1000:1000 /workspace

ENV FFMPEG_PATH=/usr/bin/ffmpeg
ENV FFPROBE_PATH=/usr/bin/ffprobe
ENV NODE_ENV=production

WORKDIR /app

COPY --from=dependencies /app/package.json /app/bun.lock /app/tsconfig.json /app/tsconfig.base.json ./
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=dependencies /app/packages ./packages
COPY --from=dependencies /app/contracts ./contracts
COPY --from=dependencies /runtime/${PACK_DIR} ./${PACK_DIR}
COPY packages/identity/assets/fonts/*.woff2 packages/identity/assets/fonts/OFL-*.txt /opt/l-edit/fonts/
RUN bun -e 'import {loadStudioPack} from "./packages/pipeline/src/hosted/studio/pack/load.ts"; loadStudioPack()'
RUN bun run packages/assembly/src/remotion/ensure-browser.ts

FROM assembler-root AS service
COPY --from=assembler-root / /sandbox-root/
RUN printf '127.0.0.1 localhost\n::1 localhost\n' > /sandbox-root/etc/hosts
RUN mkdir /backlot-canary-sentinels && chown 1000:1000 /backlot-canary-sentinels
USER 1000:1000
ENTRYPOINT ["bun", "run", "packages/bridge/assembly-worker/server.ts"]
