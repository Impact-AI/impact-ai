# syntax=docker/dockerfile:1
# SPDX-License-Identifier: Apache-2.0

# Fixture workloads for the Node.js image tests: HTTP servers that call model providers and carry no tracing of their own,
# in every library version the qualification covers, as CommonJS and as ES modules. One image per Node (NODE=22|24|26);
# base images are pinned by digest. Each directory of /apps is an application of its own, with its own node_modules from a
# lock file: /apps/openai-5/openai.cjs, /apps/anthropic-1/anthropic.mjs, /apps/express/express.cjs, ...
# The packages are installed once, on Node 22, and the three images copy them: they are JavaScript and installed with
# --ignore-scripts, so they do not depend on the Node that runs them, and a runner builds the three images at once
# with two cores and a disk of its own.
# APPS names the directories to install, separated by spaces; empty installs all of them (the qualification matrix and the
# overhead measurements need every version). The parts of `make ci` build only what their tests run (scripts/lib.sh).
ARG NODE=22
FROM docker.io/library/node:22-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d AS node22
FROM docker.io/library/node:24-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9 AS node24
FROM docker.io/library/node:26-slim@sha256:5adad64f9a1fca2d51972caa65983634c8a774eb300d72b20f7f2a0f60368072 AS node26

FROM node22 AS install
ARG APPS=""
WORKDIR /apps
COPY --chmod=0755 versions ./
COPY --chmod=0755 src /src
RUN --mount=type=cache,target=/root/.npm \
    for dir in /apps/*/; do \
      name="$(basename "$dir")"; \
      if [ -n "$APPS" ]; then case " $APPS " in *" $name "*) ;; *) rm -rf "$dir"; continue ;; esac; fi; \
      (cd "$dir" && npm ci --ignore-scripts --omit=dev --no-audit --no-fund --loglevel=error) || exit 1; \
      case "$name" in \
        openai-agents-*) cp /src/openai-agents.cjs /src/openai-agents.mjs /src/serve.cjs "$dir" ;; \
        openai-*) cp /src/openai.cjs /src/openai.mjs "$dir" ;; \
        anthropic-*) cp /src/anthropic.cjs /src/anthropic.mjs "$dir" ;; \
        bedrock-agent-*) cp /src/bedrock-agent.cjs /src/bedrock-agent.mjs /src/serve.cjs "$dir" ;; \
        bedrock-*) cp /src/bedrock.cjs /src/bedrock.mjs /src/serve.cjs "$dir" ;; \
        langchain-*|langgraph-*) cp /src/langchain.cjs /src/langchain.mjs /src/serve.cjs "$dir" ;; \
        ai-*) cp /src/ai.cjs /src/ai.mjs /src/serve.cjs "$dir" ;; \
        genai-*) cp /src/genai.cjs /src/genai.mjs /src/serve.cjs "$dir" ;; \
        mistral-*) cp /src/mistral.cjs /src/mistral.mjs /src/serve.cjs "$dir" ;; \
        adk-*) cp /src/adk.cjs /src/adk.mjs /src/serve.cjs "$dir" ;; \
        express) cp /src/express.cjs "$dir" ;; \
        own-otel) cp /src/openai.cjs /src/own-otel.cjs "$dir" ;; \
        langsmith) cp /src/langsmith.cjs "$dir" ;; \
        context) cp /src/context.cjs "$dir" ;; \
        mcp-*) cp /src/mcp.cjs /src/mcp.mjs /src/serve.cjs "$dir" ;; \
        mastra-*) cp /src/mastra.cjs /src/mastra.mjs /src/serve.cjs "$dir" ;; \
      esac; \
    done

FROM node${NODE} AS app
WORKDIR /apps
COPY --from=install /apps /apps
COPY --from=install /src /src
EXPOSE 8000
