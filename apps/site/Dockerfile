# syntax=docker/dockerfile:1
FROM node:26.15.1-trixie-slim AS build
WORKDIR /workspace
ENV NEXT_TELEMETRY_DISABLED=1

RUN npm install -g pnpm@12.21.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches/ patches/
COPY --parents apps/*/package.json packages/*/package.json ./
RUN --mount=type=cache,id=niceeval-site-pnpm,target=/pnpm/store \
    pnpm --filter @niceeval/site... install --store-dir=/pnpm/store --frozen-lockfile --ignore-scripts

# A page edit should reuse both the install and the NiceEval runtime build.
COPY INIT.md ./
COPY packages/niceeval/ packages/niceeval/
RUN pnpm run build:package

COPY vercel.json ./
COPY apps/site/ apps/site/
ARG GIT_SHA
RUN NICEEVAL_SITE_SELF_HOSTED=1 SENTRY_RELEASE="${GIT_SHA:+site@}${GIT_SHA}" \
    pnpm --filter @niceeval/site run build

FROM node:26.15.1-trixie-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000

# Linked layers cannot resolve user names. The Node image uses 1000:1000.
COPY --link --from=build --chown=1000:1000 /workspace/apps/site/.next/standalone/node_modules ./node_modules
COPY --exclude=node_modules --from=build --chown=node:node /workspace/apps/site/.next/standalone ./
COPY --from=build --chown=node:node /workspace/apps/site/.next/static ./apps/site/.next/static
COPY --from=build --chown=node:node /workspace/apps/site/.next/server/sentry-profile-assets.json ./apps/site/.next/server/
COPY --link --from=build --chown=1000:1000 /workspace/apps/site/public ./apps/site/public

USER node
RUN cd apps/site && node --input-type=module -e 'const { nodeProfilingIntegration } = await import("@sentry/profiling-node"); nodeProfilingIntegration();'
RUN --network=none --mount=type=bind,from=build,source=/workspace/apps/site/scripts/check-container.mjs,target=/tmp/check-container.mjs \
    set -eu; \
    node apps/site/server.js & \
    server_pid=$!; \
    trap 'kill "$server_pid"' EXIT; \
    node /tmp/check-container.mjs
EXPOSE 3000
CMD ["node", "apps/site/server.js"]
