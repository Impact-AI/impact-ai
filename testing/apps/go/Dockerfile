# syntax=docker/dockerfile:1
# SPDX-License-Identifier: Apache-2.0

# The fixture workload of network capture: a Go program that calls a model provider over HTTP. It is built with its symbols
# (no -s, no -w): the eBPF reader finds a Go program's functions in them. Base images are pinned by digest.
FROM --platform=$BUILDPLATFORM docker.io/library/golang:1.27.3@sha256:e519d3b0a5b285e5aa53ab9eef02bc6bbb9cb04608389b743a136a9ce75f0d1e AS build
ARG TARGETOS=linux
ARG TARGETARCH
WORKDIR /src
COPY go.mod main.go ./
RUN CGO_ENABLED=0 GOOS="${TARGETOS}" GOARCH="${TARGETARCH}" go build -trimpath -o /out/caller .

FROM gcr.io/distroless/static:nonroot@sha256:25ac8f0c3b2334a9eb05452266bd4697864a8c8ef0ef71e5e6480d7f92868329
COPY --from=build /out/caller /caller
USER 65532:65532
ENTRYPOINT ["/caller"]
