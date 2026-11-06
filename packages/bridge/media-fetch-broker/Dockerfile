FROM node:22-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends util-linux && rm -rf /var/lib/apt/lists/*
COPY packages/bridge/media-fetch-broker/package.json packages/bridge/media-fetch-broker/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY packages/bridge/media-fetch-broker/server.mjs packages/bridge/media-fetch-broker/document.mjs packages/bridge/media-fetch-broker/document-parser.mjs packages/bridge/media-fetch-broker/document-extractor.mjs packages/bridge/media-fetch-broker/limited-child.mjs packages/bridge/media-fetch-broker/document-canary.mjs packages/bridge/media-fetch-broker/resource-canary-child.mjs ./
USER node
ENV NODE_ENV=production
CMD ["node", "server.mjs"]
