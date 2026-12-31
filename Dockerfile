# syntax=docker/dockerfile:1

# Debian rather than Alpine: better-sqlite3 carries its own binaries, so the image
# builds without a compiler toolchain, and glibc is the one this has always run
# on. Bookworm rather than Trixie is measured, not inertia: DECISIONS.md §23.
FROM node:26-bookworm-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY web/package.json ./web/
# No install scripts: better-sqlite3's binary is in its package, and npm would
# otherwise try to compile it. It also means no dependency runs code at build.
RUN npm ci --ignore-scripts

COPY tsconfig*.json ./
COPY shared ./shared
COPY server ./server
COPY web ./web
RUN npm run build --workspace=web \
 && npm run build --workspace=server

# Prune to production dependencies for the runtime image.
RUN npm ci --ignore-scripts --omit=dev --workspace=server --include-workspace-root

FROM node:26-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    ONKI_DATA_DIR=/data \
    ONKI_WEB_ROOT=/app/web/dist \
    PORT=8080

# Patched, then emptied of what nothing here runs. A package that is not in the
# image cannot be exploited in it, and most of what a scan finds is in Debian's
# own tools rather than in anything onki uses. What stays: node, tini, a shell
# and tar, which is what `kubectl cp` needs to take a copy of the database. CA
# certificates are not installed because Node carries its own.
#
# One command, because a file removed in a later layer is still in the image.
# dpkg goes last and by hand: it cannot remove itself.
RUN apt-get update \
 && apt-get upgrade -y \
 && apt-get install -y --no-install-recommends tini \
 && rm -rf /var/lib/apt/lists/* \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
 && dpkg --purge --force-remove-essential --force-remove-protected --force-depends \
      apt gzip login passwd mount util-linux util-linux-extra bsdutils \
      ncurses-bin ncurses-base bash libtinfo6 libsystemd0 libudev1 perl-base

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/server/package.json ./server/
COPY --from=build /app/web/dist ./web/dist
COPY --from=build /app/package.json ./

RUN mkdir -p /data && chown -R node:node /data /app
USER node
VOLUME ["/data"]
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=4s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server/dist/server/src/index.js"]
