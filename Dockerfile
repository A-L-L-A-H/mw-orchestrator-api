# syntax=docker/dockerfile:1

FROM oven/bun:1.4.5-debian AS build
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json bun.lock bunfig.toml ./
COPY apps/api/package.json apps/api/package.json
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build

FROM oven/bun:1.4.5-debian AS runtime
ENV NODE_ENV=production \
    API_HOST=0.0.0.0 \
    API_PORT=3000 \
    LOG_TO_FILE=false \
    LOG_PRETTY=false \
    PRINT_ROUTES=false \
    ATTACHMENT_STORAGE_DIR=/var/lib/moonwitness/attachments \
    MOONWITNESS_CORPUS_ROOT=/app/corpus
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=build /app/apps/api/dist ./apps/api/dist
COPY --from=build /app/package.json /app/bun.lock /app/bunfig.toml ./
COPY --from=build /app/apps/api/package.json ./apps/api/package.json
COPY --from=build /app/corpus ./corpus
RUN mkdir -p /var/lib/moonwitness/attachments && chown -R bun:bun /var/lib/moonwitness
USER bun
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
    CMD ["bun", "-e", "fetch('http://127.0.0.1:3000/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["bun", "apps/api/dist/server.js"]
