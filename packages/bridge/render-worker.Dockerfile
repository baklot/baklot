# The service uses Cloud Run's sandbox launcher and an immutable, credential-free root.
FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS blender-download
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates=20250419+deb13u1 curl=8.14.1-2+deb13u7 \
    python3=3.13.5-1 python3.13=3.13.5-2+deb13u5 && rm -rf /var/lib/apt/lists/*
# Resume interrupted transfers, falling back to the official mirror only on a primary HTTP 403.
RUN set -eu; \
    archive="${TMPDIR:-/tmp}/blender.tar.xz"; \
    : > "$archive"; \
    primary='https://download.blender.org/release/Blender5.2/blender-5.2.4-linux-x64.tar.xz'; \
    mirror='https://mirror.blender.org/release/Blender5.2/blender-5.2.4-linux-x64.tar.xz'; \
    for url in "$primary" "$mirror"; do \
      for attempt in 1 2 3 4 5 6; do \
        if response="$(curl -fL --continue-at - -o "$archive" --write-out '%{http_code}' "$url")"; then \
          break 2; \
        else \
          status=$?; \
        fi; \
        if [ "$url" = "$primary" ] && [ "$status" -eq 22 ] && [ "$response" = 403 ]; then \
          echo 'Primary Blender download returned HTTP 403; switching to the official mirror.'; \
          : > "$archive"; \
          break; \
        fi; \
        if [ "$attempt" -eq 6 ]; then \
          exit "$status"; \
        fi; \
        echo "Blender download failed (curl $status); resuming from $(wc -c < "$archive") bytes."; \
        sleep 5; \
      done; \
    done; \
    printf '%s  %s\n' '2fd14c50987426897ba60237ee996edf2b4151f4b1a72a460ca20be58c1d2d86' "$archive" | sha256sum -c -; \
    mkdir -p /opt/blender; \
    python3 -c 'import sys,tarfile; t=tarfile.open(sys.argv[1], "r:xz"); members=t.getmembers(); root=members[0].name.split("/")[0]; t.extractall("/tmp/blender-extract", filter="data")' "$archive"; \
    mv /tmp/blender-extract/blender-5.2.4-linux-x64/* /opt/blender/; \
    rm -rf "$archive" /tmp/blender-extract

FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS dependencies
ARG PACK_DIR=packs/starter
WORKDIR /app
COPY package.json bun.lock tsconfig.json tsconfig.base.json ./
COPY packages ./packages
COPY ${PACK_DIR} ./${PACK_DIR}
COPY contracts ./contracts
COPY scripts/pack ./scripts/pack
COPY scripts/studio/gate-release.ts ./scripts/studio/gate-release.ts
RUN bun install --frozen-lockfile --ignore-scripts \
    && bun scripts/pack/link.ts "$PACK_DIR" && bun "$PACK_DIR/release.ts" --check \
    && bun scripts/pack/stage-runtime.ts "$PACK_DIR" "/runtime/$PACK_DIR"

FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS render-root
ARG PACK_DIR=packs/starter
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg=7:7.1.5-0+deb13u1 imagemagick=8:7.1.1.43+dfsg1-1+deb13u14 \
    imagemagick-7.q16=8:7.1.1.43+dfsg1-1+deb13u14 potrace=1.16-2+b2 \
    python3=3.13.5-1 python3.13=3.13.5-2+deb13u5 python3-numpy=1:2.2.4+ds-1 \
    python3-pil=11.1.0-5+deb13u4 python3-opencv=4.10.0+dfsg-5 \
    libxi6=2:1.8.2-1 libxxf86vm1=1:1.1.4-1+b4 libxfixes3=1:6.0.0-2+b4 \
    libxrender1=1:0.9.12-1 libxkbcommon0=1.7.0-2 libsm6=2:1.2.6-1 libgl1=1.7.0-1+b2 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=blender-download /opt/blender /opt/blender
RUN ln -s /opt/blender/blender /usr/local/bin/blender && mkdir /workspace && chown 1000:1000 /workspace
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=dependencies /app/packages ./packages
COPY contracts ./contracts
COPY packages/bridge/render-worker/check-tools /opt/render/check-tools
RUN chmod 755 /opt/render/check-tools
COPY --from=dependencies /runtime/${PACK_DIR} ./${PACK_DIR}
RUN bun -e 'import {loadStudioPack} from "./packages/pipeline/src/hosted/studio/pack/load.ts"; loadStudioPack()'

FROM render-root AS service
LABEL org.baklot.pack.roots="/app,/sandbox-root/app" org.baklot.pack.layers="runtime,media"
COPY --from=render-root / /sandbox-root/
USER 1000:1000
CMD ["bun", "run", "/app/packages/bridge/render-worker/server.ts"]
