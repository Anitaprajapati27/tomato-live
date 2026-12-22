FROM node:20-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends redis-server tini \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build && cp src/db/schema.sql dist/db/schema.sql \
 && npm prune --omit=dev

COPY docker-entrypoint.sh ./
RUN sed -i 's/\r$//' docker-entrypoint.sh && chmod +x docker-entrypoint.sh

ENV NODE_ENV=production \
    REDIS_URL=redis://127.0.0.1:6379 \
    WEBHOOK_SECRET=whsec_aiopen_r2_test
EXPOSE 3000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["./docker-entrypoint.sh"]