# echo, a test service for shade-services (plan step H6): one file on Node's standard library, run as the unprivileged
# node user. The same pinned base as shade-services' own image; its Debian packages get the security fixes released
# since that digest (the host's Trivy scan refuses fixable high or critical findings), and npm and yarn go (corepack
# too, before Node 25), since nothing here runs them.
FROM node:26-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1
ENV NODE_ENV=production
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/* \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
 && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
COPY server.js ./
USER node
EXPOSE 8080
CMD ["node", "server.js"]
