# shade-programs' image (decision 0002 point 14): its API, built from TypeScript, run as the unprivileged node user.
# The same pinned base as SHADE's image. It drives Docker with the `docker` command, copied from Docker's own image;
# give it the socket and the socket's group (README).
FROM node:26-trixie-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc AS build
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# Node 26's image has no corepack: pnpm comes from npm, at the version in package.json's `packageManager`.
RUN npm install -g --no-audit --no-fund "$(node -p "require('./package.json').packageManager")"  && pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build && pnpm prune --prod

FROM docker:29.10.0-cli@sha256:34507eb5069d8be82c95dd3b6987d4250fd5fee49b82e2509b7d7a7030740d6d AS docker

FROM node:26-trixie-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc AS runtime
ENV NODE_ENV=production
ENV SHADE_PROGRAMS_DATA=/data
# The base's own packages get Debian's security fixes released since the digest above (Trivy fails the image on
# fixable ones), as in SHADE's image. npm and yarn come with the Node image (corepack too before Node 25) but nothing
# runs them here (the build stage installed every package), so they go, with the advisories of the packages they
# bundle.
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/* \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
 && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
RUN mkdir /data && chown node:node /data && chmod 700 /data
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json LICENSE ./
USER node
VOLUME /data
EXPOSE 8090 3128
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s   CMD node -e "fetch('http://127.0.0.1:' + (process.env.SHADE_PROGRAMS_PORT || 8090) + '/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "dist/server.js"]
