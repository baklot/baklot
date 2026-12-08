# Cloud Run sandbox launcher is a Preview feature. Deploy only as a dedicated,
# IAM-protected second-generation service with sandboxLauncher enabled. The
# parent filesystem must not contain credentials, mounts or unrelated media.
FROM oven/bun:1.4.4-slim AS whisper-build
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential=12.12 ca-certificates=20250419+deb13u1 \
    cmake=3.31.6-2 curl=8.14.1-2+deb13u7 && rm -rf /var/lib/apt/lists/*
WORKDIR /build
RUN curl -fL --retry 5 --retry-delay 5 --retry-all-errors -o whisper.tar.gz https://github.com/ggml-org/whisper.cpp/archive/refs/tags/v1.9.5.tar.gz \
    && echo "ff1a9053feb509ff9d7729703355541ae9690073a6b1c40eb692c962e0dc1720  whisper.tar.gz" | sha256sum -c - \
    && sha256sum whisper.tar.gz \
    && mkdir source && tar -xzf whisper.tar.gz --strip-components=1 -C source \
    && cmake -S source -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
       -DWHISPER_BUILD_IS_DEV=OFF -DWHISPER_BUILD_TESTS=OFF -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF \
    && cmake --build build --parallel --target whisper-cli whisper-vad-speech-segments
RUN mkdir -p /models \
    && curl -fL --retry 5 --retry-delay 5 --retry-all-errors -o /models/ggml-large-v3-turbo-q5_0.bin \
       https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo-q5_0.bin \
    && echo "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2  /models/ggml-large-v3-turbo-q5_0.bin" | sha256sum -c - \
    && curl -fL --retry 5 --retry-delay 5 --retry-all-errors -o /models/ggml-silero-v5.1.2.bin \
       https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/ggml-silero-v5.1.2.bin \
    && echo "29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf  /models/ggml-silero-v5.1.2.bin" | sha256sum -c -

FROM oven/bun:1.4.4-slim AS decoder-dependencies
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

FROM oven/bun:1.4.4-slim AS decoder-root
ARG PACK_DIR=packs/starter
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg=7:7.1.5-0+deb13u1 tesseract-ocr=5.5.0-1+b1 \
    tesseract-ocr-eng=1:4.1.0-2 tesseract-ocr-osd=1:4.1.0-2 \
    curl=8.14.1-2+deb13u7 ca-certificates=20250419+deb13u1 && rm -rf /var/lib/apt/lists/*
COPY --from=whisper-build /build/build/bin/whisper-cli /usr/local/bin/whisper-cli
COPY --from=whisper-build /build/build/bin/whisper-vad-speech-segments /usr/local/bin/whisper-vad-speech-segments
COPY --from=whisper-build /models/ /opt/whisper/
RUN whisper-cli --version && ffmpeg -version | head -n 1 && ffprobe -version | head -n 1 && tesseract --version \
    && dpkg-query -W ffmpeg tesseract-ocr tesseract-ocr-eng tesseract-ocr-osd \
    && sha256sum /opt/whisper/ggml-large-v3-turbo-q5_0.bin /opt/whisper/ggml-silero-v5.1.2.bin
RUN mkdir /workspace && chown 1000:1000 /workspace
WORKDIR /app
COPY --from=decoder-dependencies /app/node_modules ./node_modules
COPY --from=decoder-dependencies /app/packages ./packages
COPY contracts ./contracts
RUN test -r contracts/studio/tools/ffmpeg.json && test -r contracts/studio/tools/ffprobe.json \
    && test -r contracts/studio/tool-commands/l-f.json
COPY --from=decoder-dependencies /runtime/${PACK_DIR} ./${PACK_DIR}
RUN bun -e 'import {loadStudioPack} from "./packages/pipeline/src/hosted/studio/pack/load.ts"; loadStudioPack()'
COPY packages/bridge/inspection-worker ./packages/bridge/inspection-worker

FROM decoder-root AS service
LABEL org.baklot.pack.roots="/app,/sandbox-root/app" org.baklot.pack.layers="runtime,media"
# The launcher can read this immutable root, but it contains no parent runtime
# files. Each sandbox receives its own /tmp and no mounts or environment.
COPY --from=decoder-root / /sandbox-root/
RUN mkdir /backlot-canary-sentinels && chown 1000:1000 /backlot-canary-sentinels
USER 1000:1000
CMD ["bun", "run", "/app/packages/bridge/inspection-worker/server.ts"]
