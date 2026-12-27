# The shared Open3DJ MCP server (server.ts) for a Hugging Face Space. It fetches the source
# at one exact commit, so the Space needs only this file and README.md. To update, change REF.
# The image is the one the repository's Dockerfile pins.
FROM node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c

ARG REF=2499203ac5a06840b65361388cdac14e31dd17b5
ADD https://codeload.github.com/NeuralDEEPnet/Open3DJ/tar.gz/${REF} /tmp/source.tar.gz

ENV NODE_ENV=production
WORKDIR /app
RUN tar -xzf /tmp/source.tar.gz --strip-components=1 \
 && rm /tmp/source.tar.gz \
 && npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && rm -rf /root/.npm

USER node
ENV PORT=7860
EXPOSE 7860
CMD ["node", "/app/scripts/space/server.ts"]
