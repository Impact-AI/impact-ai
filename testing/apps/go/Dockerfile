# syntax=docker/dockerfile:1
# SPDX-License-Identifier: Apache-2.0

# The fixture workload of network capture: a Go program that calls a model provider over HTTP. It is built with its symbols
# (no -s, no -w): the eBPF reader finds a Go program's functions in them. Base images are pinned by digest.
FROM --platform=$BUILDPLATFORM docker.io/library/golang:1.27.4@sha256:6c84d962396dfb090cedb41e7ec9e9f979888641bb159a317a2bcb11c4f99bd5 AS build
ARG TARGETOS=linux
ARG TARGETARCH
WORKDIR /src
COPY go.mod main.go ./
RUN CGO_ENABLED=0 GOOS="${TARGETOS}" GOARCH="${TARGETARCH}" go build -trimpath -o /out/caller .

FROM gcr.io/distroless/static:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5
COPY --from=build /out/caller /caller
USER 65532:65532
ENTRYPOINT ["/caller"]
