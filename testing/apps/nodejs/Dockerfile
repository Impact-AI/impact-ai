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
FROM docker.io/library/node:22-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS node22
FROM docker.io/library/node:24-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS node24
FROM docker.io/library/node:26-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS node26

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
