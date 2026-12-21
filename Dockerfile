# Pinned Antigravity release, one archive per image architecture.
ARG TARGETARCH
FROM scratch AS agy-amd64
ADD --checksum=sha256:e27ebe5049e0dd31d5d7340ac02375e15cacc892e879050343ad2446ffb35a5b https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.32-6473668667244544/linux-x64/cli_linux_x64.tar.gz /agy.tar.gz
FROM scratch AS agy-arm64
ADD --checksum=sha256:81645d3773b58e47a172b714110cc86ac98ff3533d60bd6169b736234817fa32 https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.32-6473668667244544/linux-arm/cli_linux_arm64.tar.gz /agy.tar.gz
FROM agy-${TARGETARCH} AS agy
FROM docker/compose-bin:v5.5.1@sha256:14162382692aae43977f79effa64a499d61de19d4645461881daaf88773f7e74 AS compose-bin
FROM node:22.23.4-bookworm-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d AS dependencies
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git util-linux ffmpeg poppler-utils docker.io jq python3 python-is-python3 && rm -rf /var/lib/apt/lists/*
COPY --from=compose-bin /docker-compose /usr/local/bin/docker-compose
ENV PNPM_HOME=/opt/pnpm COREPACK_HOME=/opt/corepack COREPACK_DEFAULT_TO_LATEST=0
ENV PATH=/opt/pnpm:$PATH
# `pnpm add --global` never reads a pnpm-workspace.yaml, so the seven-day hold on
# the native CLI installs below lives in the global pnpm rc (an immature pin fails the build).
RUN corepack enable && corepack prepare pnpm@10.30.3 --activate \
    && pnpm config set --global global-bin-dir /usr/local/bin \
    && pnpm config set --global minimum-release-age 10080 \
    && pnpm config set --global trust-policy no-downgrade \
    && pnpm config set --global block-exotic-subdeps true
COPY package.json pnpm-workspace.yaml ./
COPY docker/pnpm-lock.yaml ./pnpm-lock.yaml
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY . .
FROM dependencies AS test
RUN pnpm verify
FROM dependencies AS runtime
# Isolated agents run this CLI in the relay; do not bind-mount the
# operator's ~/.codex. Managed builds resolve a concrete version for the cache key;
# it is a ceiling: the seven-day hold installs the highest mature release at or below it
# (an updater from before 0.101.0 passes npm's latest, which may be too new).
ARG CODEX_CLI_VERSION=latest
RUN spec=latest; [ "$CODEX_CLI_VERSION" = latest ] || spec="<=$CODEX_CLI_VERSION"; \
    pnpm add --global --ignore-scripts "@openai/codex@$spec" && command -v codex && codex --version
# Restricted correspondence keeps its independently audited tool inventory.
COPY docker/task-codex/package.json docker/task-codex/pnpm-lock.yaml /opt/ez-task-codex/
RUN cp docker/engine-pnpm-workspace.yaml /opt/ez-task-codex/pnpm-workspace.yaml \
    && pnpm --dir /opt/ez-task-codex install --frozen-lockfile --ignore-scripts \
    && task_version="$(node -p 'require("/opt/ez-task-codex/package.json").dependencies["@openai/codex"]')" \
    && test "$(/opt/ez-task-codex/node_modules/.bin/codex --version)" = "codex-cli ${task_version}"
# Isolated agents run the selected CLI in the relay; host-capable agents reuse
# the host installation instead. OpenCode carries no task-runner pin because
# restricted messaging tasks stay on the audited Codex above.
# Pin the reviewed CLI for repeatable release images.
ARG OPENCODE_CLI_VERSION=1.19.6
RUN pnpm add --global --allow-build=opencode-ai@${OPENCODE_CLI_VERSION} opencode-ai@${OPENCODE_CLI_VERSION} && command -v opencode && opencode --version
# Isolated agents select pi from the relay menu; the binary must resolve on
# the relay PATH just like codex/opencode above.
# Pin the reviewed CLI for repeatable release images.
ARG PI_CLI_VERSION=1.9.0
RUN pnpm add --global --ignore-scripts @earendil-works/pi-coding-agent@${PI_CLI_VERSION} && command -v pi
# Isolated agents select Claude Code from the relay menu with an agent-bound
# CLAUDE_CONFIG_DIR login (control/cli/claude). Pin the reviewed CLI.
# 2.1.354, the first release that knows claude-opus-5-6 and claude-sonnet-5-6, is an
# owner-approved exception to the seven-day hold (2026-12-21). The exclude names that
# exact version of the CLI and its platform packages, so no later pin inherits it.
ARG CLAUDE_CLI_VERSION=2.1.354
RUN for platform in '' -linux-x64 -linux-arm64 -linux-x64-musl -linux-arm64-musl -darwin-x64 -darwin-arm64 -win32-x64 -win32-arm64; do \
      set -- "$@" "--config.minimumReleaseAgeExclude=@anthropic-ai/claude-code${platform}@2.1.354"; done \
    && pnpm add --global "$@" --allow-build=@anthropic-ai/claude-code@${CLAUDE_CLI_VERSION} @anthropic-ai/claude-code@${CLAUDE_CLI_VERSION} && command -v claude && claude --version
# Isolated agents select Antigravity from the relay menu with an agent-bound
# HOME login (control/cli/agy). Pin the reviewed release; runs never self-update.
RUN --mount=type=bind,from=agy,target=/tmp/agy tar -xzf /tmp/agy/agy.tar.gz -C /tmp antigravity && install -m 0755 /tmp/antigravity /usr/local/bin/agy && rm /tmp/antigravity && AGY_CLI_DISABLE_AUTO_UPDATE=true HOME=/tmp agy --version
RUN chmod +x docker/entrypoint.sh bin/ez bin/ezenciel-agents* && mkdir -p /state/control /state/home /workspace && chown node:node /state/control /state/home /workspace
RUN node -e 'for (const [name, target] of Object.entries(require("./package.json").bin)) require("node:fs").symlinkSync("/app/" + target, "/usr/local/bin/" + name); require("node:fs").symlinkSync("/app/bin/ez", "/usr/local/bin/ez")'
# Build identity for relay status (package version stays release-owned).
ARG BUILD_TAG=""
ARG BUILD_SHA=""
RUN node -e 'require("node:fs").writeFileSync("/app/build.json",JSON.stringify({tag:process.env.BUILD_TAG||"",sha:process.env.BUILD_SHA||"",codexVersion:require("node:child_process").execFileSync("codex",["--version"],{encoding:"utf8"}).trim()})+"\n")'
ENV HOME=/state/home EZ_AGENT_WORKSPACE=/workspace EZ_CONTROL_DIR=/state/control EZ_EXECUTOR_CLI=grok PATH=/app/bin:/opt/pnpm:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
WORKDIR /workspace
ENTRYPOINT ["/app/docker/entrypoint.sh"]
CMD ["start"]
