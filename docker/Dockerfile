FROM node:20-bookworm-slim

RUN apt-get update -qq \
  && apt-get install -y --no-install-recommends git curl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g homey --no-audit --no-fund

WORKDIR /app
COPY server.js /app/server.js

RUN mkdir -p /data/repos

ENV PORT=8089
ENV DATA_DIR=/data

EXPOSE 8089

CMD ["node", "/app/server.js"]
