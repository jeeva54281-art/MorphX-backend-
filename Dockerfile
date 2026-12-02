# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl g++ libcurl4-openssl-dev \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY backend/flight-search.cpp backend/flight-search.hpp backend/flight-search-main.cpp ./backend/
COPY scripts/build-flight-search.sh ./scripts/
RUN sh scripts/build-flight-search.sh

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates libcurl4 python3 \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -m 0700 -o node -g node /app/.data
COPY --from=build /app/node_modules ./node_modules/
COPY --from=build /app/.data/flight-search/worker /usr/local/bin/morphx-flight-search
COPY backend/ ./backend/
COPY scripts/serve.mjs scripts/http-asset.mjs ./scripts/
ENV NODE_ENV=production MORPHX_RUNTIME=production MORPHX_FLIGHT_SEARCH_BIN=/usr/local/bin/morphx-flight-search
USER node
EXPOSE 8080
CMD ["node", "scripts/serve.mjs", "--host", "0.0.0.0", "--port", "8080"]
