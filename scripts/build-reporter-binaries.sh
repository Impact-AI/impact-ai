#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0

# The reporter as static binaries for the machines that run `reporter exchange-aws` (the key command of the AWS targets): one
# file per system and architecture, reporter-<os>-<arch> for linux and darwin on amd64 and arm64, in <out dir>.
#
#   scripts/build-reporter-binaries.sh <version> [<out dir>]        (default build/release/reporter)
#
# The binaries are the code of the reporter image (reporter/cmd/reporter), built with the Go toolchain mise.toml pins and no
# C library (CGO_ENABLED=0), with -trimpath and no VCS stamp, so that the same source builds the same file. The release attaches
# them to its GitHub release, listed with their SHA-256 in the signed SHA256SUMS (scripts/github-release.sh): the command
# impact.ai shows downloads the one for the machine, checks it against SHA256SUMS and runs `reporter exchange-aws`.
# The script then runs the one that matches this machine, to see that it starts and names the version. REPORTER_TARGETS
# (os/arch, separated by spaces) narrows the build for a test.
set -euo pipefail
cd "$(dirname "$0")/.."

die() {
  echo "build-reporter-binaries: $*" >&2
  exit 1
}

if [ $# -lt 1 ] || [ $# -gt 2 ]; then
  echo "usage: scripts/build-reporter-binaries.sh <version> [<out dir>]" >&2
  exit 2
fi
number="${1#v}"
[[ "$number" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$ ]] || die "'$1' is not a version"
out="${2:-build/release/reporter}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
rm -f "$out"/reporter-*

built=()
for target in ${REPORTER_TARGETS:-linux/amd64 linux/arm64 darwin/amd64 darwin/arm64}; do
  os="${target%/*}"
  arch="${target#*/}"
  (cd reporter && CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" \
    go build -trimpath -buildvcs=false -ldflags "-s -w -X main.version=$number" -o "$out/reporter-$os-$arch" ./cmd/reporter) ||
    die "the build for $os/$arch failed"
  built+=("$out/reporter-$os-$arch")
done

# a bill of materials beside each binary, from the build information Go embeds in it (scripts/go_binary_sbom.py)
python3 scripts/go_binary_sbom.py --version "$number" "${built[@]}" >/dev/null ||
  die "the bills of materials could not be written"
# a file that is not a static executable of the system it names is not released
if command -v file >/dev/null 2>&1; then
  for binary in "$out"/reporter-linux-*; do
    [ -e "$binary" ] || continue
    case "$binary" in *.spdx.json) continue ;; esac
    file "$binary" | grep -q 'statically linked' || die "$binary is not statically linked"
  done
fi

host_os="$(uname -s | tr '[:upper:]' '[:lower:]')"
case "$(uname -m)" in
  x86_64 | amd64) host_arch=amd64 ;;
  aarch64 | arm64) host_arch=arm64 ;;
  *) host_arch="" ;;
esac
if [ -n "$host_arch" ] && [ -x "$out/reporter-$host_os-$host_arch" ]; then
  said="$("$out/reporter-$host_os-$host_arch" -version)" || die "reporter-$host_os-$host_arch does not start"
  [ "$said" = "impact-reporter $number" ] || die "reporter-$host_os-$host_arch says '$said', not 'impact-reporter $number'"
fi
ls -1 "$out"
