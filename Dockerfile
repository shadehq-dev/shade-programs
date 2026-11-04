# shade-host's image (decision 0024): its API, built from TypeScript, run as the unprivileged node user.
# The same pinned base as SHADE's image. It drives Docker with the `docker` command, copied from Docker's own image;
# give it the socket and the socket's group (README).
FROM node:22-bookworm-slim@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392 AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build && pnpm prune --prod

FROM docker:29.9.3-cli@sha256:4d742ab934c2149b628bf26369ac3ec51cb91e2e28fe6722a0e86a6d6efc4bd5 AS docker

FROM node:22-bookworm-slim@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392 AS runtime
ENV NODE_ENV=production
ENV SHADE_HOST_DATA=/data
# The base's own packages get Debian's security fixes released since the digest above (Trivy fails the image on
# fixable ones), as in SHADE's image. npm, corepack and yarn come with the Node image but nothing runs them here (the
# build stage installed every package), so they go, with the advisories of the packages they bundle.
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/* \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
 && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
RUN mkdir /data && chown node:node /data
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json LICENSE ./
USER node
VOLUME /data
EXPOSE 8090 3128
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s   CMD node -e "fetch('http://127.0.0.1:' + (process.env.SHADE_HOST_PORT || 8090) + '/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "dist/server.js"]
