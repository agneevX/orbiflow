# Multi-arch slim server image:
# Stage 1 compiles the static SPA, bundles & minifies server.mjs, and prepares
# minimal pure-JS production dependencies on $BUILDPLATFORM (no QEMU npm overhead).
FROM --platform=$BUILDPLATFORM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY index.html tsconfig.json vite.config.ts server.ts ./
COPY public ./public
COPY src ./src
COPY server ./server

RUN npm run build && \
  rm -rf /app/dist/assets/aistudio && \
  npx esbuild server.ts --bundle --platform=node --format=esm --minify --packages=external --outfile=/app/server.mjs && \
  mkdir -p /prod-deps && \
  node -e "const d = require('./package.json').dependencies; const fs = require('fs'); fs.writeFileSync('/prod-deps/package.json', JSON.stringify({ private: true, dependencies: { express: d.express, ws: d.ws, ssh2: d.ssh2 } }));" && \
  npm --prefix /prod-deps install --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund --no-package-lock && \
  find /prod-deps/node_modules -type d \( \
    -name ".github" -o -name "test" -o -name "tests" -o -name "__tests__" \
    -o -name "example" -o -name "examples" -o -name "doc" -o -name "docs" \
    -o -name "benchmark" -o -name "benchmarks" -o -name "coverage" -o -name "man" \
  \) -prune -exec rm -rf {} + && \
  rm -rf /prod-deps/node_modules/ssh2/lib/protocol/crypto/src \
         /prod-deps/node_modules/ssh2/install.js && \
  find /prod-deps/node_modules -type f \( \
    -name "*.md" -o -name "*.markdown" -o -name "*.map" \
    -o -name "*.ts" -o -name "*.mts" -o -name "*.cts" -o -name "*.flow" -o -name "*.bnf" \
    -o -name "*.c" -o -name "*.cc" -o -name "*.cpp" -o -name "*.h" -o -name "*.hpp" \
    -o -name "*.gyp" -o -name "*.gypi" -o -name "Makefile" -o -name "Gruntfile*" \
    -o -name "tsconfig*.json" -o -name ".*" \
    -o -name "LICENSE*" -o -name "LICENCE*" -o -name "NOTICE*" \
    -o -name "AUTHORS*" -o -name "CONTRIBUTORS*" -o -name "SECURITY*" \
    -o -name "CHANGELOG*" -o -name "CHANGES*" -o -name "HISTORY*" \
  \) -delete && \
  find /prod-deps/node_modules -type d -empty -delete && \
  chmod -R a+rX /app/dist /app/server.mjs /prod-deps/node_modules

# Stage 2: Minimal Alpine runtime with nodejs only (no npm, corepack, yarn, or build toolchain)
FROM alpine:3.21 AS runner
WORKDIR /app

ENV PUID=1000
ENV PGID=1000
ENV TZ=UTC
ENV NODE_ENV=production

RUN apk add --no-cache nodejs su-exec tzdata && \
  addgroup -g 1000 -S orbiflow && \
  adduser -u 1000 -S -D -H -h /config -s /sbin/nologin -G orbiflow orbiflow && \
  mkdir -p /config/cache && \
  chown -R orbiflow:orbiflow /config

COPY --from=builder /prod-deps/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server.mjs ./server.mjs
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh && \
  chmod 0755 /usr/local/bin/docker-entrypoint.sh

EXPOSE 3000
VOLUME ["/config"]

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "server.mjs"]
