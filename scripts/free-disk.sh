#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0

# Disk for the Node.js parts of `make ci` (`make ci-nodejs`, `make ci-nodejs-libraries`), and for the end-to-end jobs
# that build as many images (`make e2e-nodejs`, `make test-python-cells`, `make overhead`). Their fixture images held every
# library version the qualification covers, about 2.5 GB of packages in each of the three, and a standard runner has 14 GB
# to spare: the one part stopped with "No space left on device" and left no log, as the three end-to-end jobs did in the
# daily runs of 5 and 6 December 2026. Only in a CI job, never on a
# workstation. What the runner image carries and the kit never uses (the Android SDK, the host's .NET SDK, Haskell, Boost, CodeQL's bundles) is removed in the
# background, while the images build: removing it takes a minute, and the job has twelve.
set -euo pipefail

[ "${GITHUB_ACTIONS:-}" = true ] || exit 0
df -h / | tail -1
nohup setsid sudo -n rm -rf /usr/local/lib/android /usr/share/dotnet /opt/ghc /usr/local/share/boost \
  /opt/hostedtoolcache/CodeQL >/dev/null 2>&1 &
