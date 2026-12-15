# syntax=docker/dockerfile:1
#
# DeepSeek Harness runtime stack (gateway + per-user engine share one image).
#
#   build stage : Linux checkout of repo/, pnpm install, prebuilt native addon
#                 (POSIX flock), tsc + tsdown exactly as runtime/README.zh.md.
#   final stage : node:24 (glibc) + docker CLI (for the docker-bin bridge)
#                 + built repo + runtime/ code. No relay key is baked in.
#
# No apt-get: this network's DNS makes Debian mirrors unreachable from
# BuildKit, and nothing here needs apt. The flock addon is taken from its
# published platform package instead of compiled, and Node 24 verifies HTTPS
# with its bundled CA store.
#
# Build from the project root:
#   docker build -f deploy/Dockerfile -t dsrt:local .

FROM node:24-bookworm-slim AS build

ARG NPM_REGISTRY=https://registry.npmmirror.com

# lefthook install would need .git (excluded from the context); CI calms
# interactive tooling.
ENV LEFTHOOK=0 \
    CI=true

RUN npm install -g pnpm@11.28.5 --registry=${NPM_REGISTRY} \
 && npm cache clean --force

WORKDIR /app/repo

# Full source; .dockerignore removes node_modules/lib/dist/.git and tsbuildinfo.
COPY repo/ ./

# node-pty is only loaded lazily by the PTY terminal backend, which this
# runtime never mounts; skipping its native build avoids a C toolchain.
RUN sed -i 's/node-pty: true/node-pty: false/' pnpm-workspace.yaml

RUN pnpm install --frozen-lockfile --registry=${NPM_REGISTRY}

# Prebuilt Linux binaries from the same version published on npm: a glibc
# Node-API flock (session write lease) and the static landlock launcher.
RUN npm pack @deepseek-ai/node-addon-system-linux-x64@0.1.2 --registry=${NPM_REGISTRY} \
 && tar -xzf deepseek-ai-node-addon-system-linux-x64-0.1.2.tgz \
 && mkdir -p native/system/packages/linux-x64/bin \
 && cp -r package/bin/. native/system/packages/linux-x64/bin/ \
 && test -f native/system/packages/linux-x64/bin/glibc/system.node

# Host library build (runtime/README.zh.md, section 1). --force ignores any
# tsbuildinfo that slipped through the context.
RUN node --max-old-space-size=4096 ./node_modules/typescript/bin/tsc -b tsconfig.host.json --force

RUN ./node_modules/.bin/tsdown --config-loader native --env.DSH_BUILD_FACE host

RUN test -f /app/repo/apps/cli/lib/bin.js \
 && test -f /app/repo/packages/sdk/client/lib/index.js

# The docker CLI is only used by the gateway's stdio bridge (docker-bin.mjs)
# and connects to the mounted /var/run/docker.sock.
FROM docker:27-cli AS dockercli

FROM node:24-bookworm-slim

COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker

WORKDIR /app
COPY --from=build /app/repo /app/repo
COPY runtime/ /app/runtime/

# State directories are normally bind-mounted by docker-compose; these keep a
# bare `docker run` working too.
RUN mkdir -p /app/runtime/data/workspaces /app/runtime/data/sessions \
             /app/runtime/dsh-home/skills /app/runtime/shared-skills

ENV NODE_ENV=production \
    RUNTIME_BIND=0.0.0.0 \
    RUNTIME_PORT=8787

EXPOSE 8787

CMD ["node", "/app/runtime/server.mjs"]
