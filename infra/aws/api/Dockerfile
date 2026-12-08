# Rift API container (Next.js route handlers) for ECS Fargate.
# Build from the repository root so the npm workspaces resolve:
#   docker build -f infra/aws/api/Dockerfile --build-arg RIFT_BUILD_COMMIT="$(git rev-parse --short HEAD)" -t rift-api .
# RIFT_BUILD_COMMIT is required. It is the one version: GET /v1/health and `rift --version` (/cli/rift.mjs) both report it.
# No secrets are baked in: configuration arrives as environment variables from Secrets Manager at runtime.

# rift-fuse, the process behind `rift mount` (Linux x86_64). Built apart so the Node stage stays small.
FROM rust:1.88-bookworm AS fuse
WORKDIR /src
COPY packages/fuse/ ./
RUN cargo build --release --locked

FROM node:22-bookworm-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
ARG RIFT_BUILD_COMMIT
RUN test -n "$RIFT_BUILD_COMMIT" || { echo "build with --build-arg RIFT_BUILD_COMMIT=<git commit>" >&2; exit 1; }
ENV RIFT_BUILD_COMMIT=$RIFT_BUILD_COMMIT
# re2 (grep, P2.6 D4) is a native addon. Its prebuilt binary is fetched when available; otherwise it is compiled here.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/cli/package.json packages/cli/
COPY apps/api/package.json apps/api/
RUN npm ci
COPY . .
# rift-fuse is served beside rift.mjs, with its checksum, so `rift update` and install.sh can fetch it.
COPY --from=fuse /src/target/release/rift-fuse apps/api/public/cli/rift-fuse
RUN cd apps/api/public/cli && sha256sum rift-fuse > rift-fuse.sha256
# prebuild builds the CLI bundle into apps/api/public/cli, then `next build` runs.
RUN npm run build -w @rift/api

FROM node:22-bookworm-slim AS run
WORKDIR /app
ARG RIFT_BUILD_COMMIT
ENV NODE_ENV=production \
    RIFT_BUILD_COMMIT=$RIFT_BUILD_COMMIT \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
# Full tree (including devDependencies such as tsx) so the one-off migration task can run from this image.
COPY --from=build --chown=node:node /app /app
USER node
WORKDIR /app/apps/api
EXPOSE 3000
CMD ["/app/node_modules/.bin/next", "start", "-H", "0.0.0.0", "-p", "3000"]
