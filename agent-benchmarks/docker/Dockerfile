# syntax=docker/dockerfile:1
# Pinned to the Playwright version locked in package-lock.json (@playwright/test@1.64.1).
# mcr.microsoft.com/playwright:v1.64.1-noble ships Node 26 (>= 24 required by neo.mjs) and non-root ubuntu (uid 1000).
FROM mcr.microsoft.com/playwright:v1.64.1-noble

ARG CLAUDE_CODE_VERSION=2.1.358
ARG CODEX_VERSION=0.180.0
ARG GEMINI_CLI_VERSION=0.74.1

RUN apt-get update \
    && apt-get install -y --no-install-recommends lsof \
    && rm -rf /var/lib/apt/lists/*

RUN npm install -g --no-audit --no-fund \
        "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
        "@openai/codex@${CODEX_VERSION}" \
        "@google/gemini-cli@${GEMINI_CLI_VERSION}" \
    && npm cache clean --force

RUN mkdir -p /workspace /out /home/ubuntu \
    && chown -R ubuntu:ubuntu /workspace /out /home/ubuntu

ENV HOME=/home/ubuntu \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

USER ubuntu
WORKDIR /workspace

COPY --chown=ubuntu:ubuntu package.json package-lock.json ./
RUN npm ci --no-audit --no-fund \
    && npm cache clean --force

COPY --chown=ubuntu:ubuntu agent-benchmarks ./agent-benchmarks
COPY --chown=ubuntu:ubuntu scripts ./scripts
COPY --chown=ubuntu:ubuntu apps/interactive-benchmark-neo ./apps/interactive-benchmark-neo
COPY --chown=ubuntu:ubuntu apps/interactive-benchmark-react ./apps/interactive-benchmark-react
COPY --chown=ubuntu:ubuntu apps/interactive-benchmark-angular ./apps/interactive-benchmark-angular

CMD ["node", "agent-benchmarks/runner/runAgentBenchmark.mjs", "--help"]
