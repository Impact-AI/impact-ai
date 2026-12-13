#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0

# Check a published release the way a customer does: the signature of the chart and of each image it carries (python,
# nodejs, reporter and, from the releases that first publish them, java and dotnet), the signed SBOM of each image, and the build
# provenance GitHub recorded for all of them. These are the commands of the chart README
# ("Verify what you install"); chart/tests/test_release.py keeps the two in step.
#
#   VERSION=v0.3.0 scripts/verify-release.sh           (make verify-release)
#
# REGISTRY defaults to ghcr.io/Impact-AI/impact-ai, the repository the release runs in, which is also where the
# signing identity comes from (REPOSITORY overrides it). The chart and the images are looked for under the publish root:
# the registry host and the lowercased owner, ghcr.io/impact-ai (PUBLISH_ROOT overrides it; scripts/names.sh). Needs helm,
# cosign and, for the provenance, the GitHub CLI signed in (GH_TOKEN). VERIFY_GITHUB_ATTESTATION=0 leaves the provenance
# out: the release script runs this before the workflow has recorded it. COSIGN_PUBLIC_KEY=<file> checks signatures made
# with a key (a rehearsal against a registry of your own) instead of the release workflow's identity. VERIFY_RELEASE_FILES=1
# also checks the GitHub release's SHA256SUMS signature and the reporter binaries against it; `only` checks just those.
#
# First of all, the release is pulled the way a customer pulls it: with no credentials at all. The chart with helm,
# reading an empty registry configuration (HELM_REGISTRY_CONFIG and DOCKER_CONFIG) and no GH_TOKEN, and the manifest of
# each image the chart carries with curl, which reads no configuration and answers the registry's challenge with the
# token it hands anyone. A package that refuses is named, with the fix, and the release fails: make release signs helm
# and docker in to the registry and GH_TOKEN signs gh in, so the checks after it pass for a package only the
# organisation can pull. It prints the SHA-256 of the chart package as anyone receives it, the value to pin the chart
# by. Needs curl.
# VERIFY_ANONYMOUS_PULL=0 leaves it out: the release script runs this before the workflow's own run, against a registry
# that may be a private one of your own in a rehearsal.
set -euo pipefail

# shellcheck source=scripts/names.sh
source "$(dirname "$0")/names.sh"

: "${VERSION:?VERSION is required, for example v0.3.0}"
REGISTRY="${REGISTRY:-ghcr.io/Impact-AI/impact-ai}"
number="${VERSION#v}"
repository="${REPOSITORY:-${REGISTRY#*/}}" # Impact-AI/impact-ai
root="$(publish_root "$REGISTRY")"
chart="oci://$root/charts/$CHART_NAME"
plain=()
registry_flags=()
if [ -n "${INSECURE_REGISTRY:-}" ]; then
  plain=(--plain-http)
  registry_flags=(--allow-insecure-registry)
fi

if [ -n "${COSIGN_PUBLIC_KEY:-}" ]; then
  who=(--key "$COSIGN_PUBLIC_KEY" --insecure-ignore-tlog=true)
else
  who=(
    --certificate-identity "https://github.com/$repository/.github/workflows/release.yml@refs/tags/$VERSION"
    --certificate-oidc-issuer https://token.actions.githubusercontent.com
  )
fi

# The images a chart can carry, by their key in its values (scripts/names.sh names each): python, nodejs and reporter in
# every release, java and dotnet in the releases that published them (scripts/lib.sh, release_images).
kit_images=(python nodejs java dotnet reporter)

# image_digest <key>: the digest of an image in the values of a chart (standard input); empty when it has none. A chart
# from before the Java or .NET image has no images.java or images.dotnet, and a release made without RELEASE_JAVA or
# RELEASE_DOTNET leaves the digest empty, `digest: ""`.
image_digest() {
  awk -v name="  $1:" '/^images:/ {inside = 1; next} /^[^ #]/ {inside = 0} inside && $0 == name {found = 1; next} found && /^    digest: / {gsub(/"/, "", $2); print $2; exit}'
}

# check <what> <command>...: run a check and show its output only when it fails
check() {
  local what=$1 output
  shift
  if output="$("$@" 2>&1)"; then
    echo "   ok   $what"
  else
    echo "   FAIL $what" >&2
    echo "$output" >&2
    exit 1
  fi
}

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

# The files of the GitHub release (VERIFY_RELEASE_FILES=1 adds them, `only` checks nothing else: the release workflow's last
# step, once the release is published): the signature of SHA256SUMS, and against it the reporter's static binaries,
# which `reporter exchange-aws` runs from (the checks impact.ai's key command makes), the Lambda layers and the host
# packages.
verify_release_files() {
  local files="$scratch/files" binary
  mkdir "$files"
  echo "== the files of the GitHub release $VERSION"
  check "download of SHA256SUMS, the reporter binaries, the layers and the host packages" gh release download "$VERSION" \
    --repo "$repository" --dir "$files" --pattern SHA256SUMS --pattern SHA256SUMS.sigstore.json --pattern 'reporter-*' \
    --pattern 'impact-ai-*'
  check "signature of SHA256SUMS" cosign verify-blob "$files/SHA256SUMS" --bundle "$files/SHA256SUMS.sigstore.json" ${who[@]+"${who[@]}"}
  local number="${VERSION#v}"
  for binary in reporter-linux-amd64 reporter-linux-arm64 reporter-darwin-amd64 reporter-darwin-arm64 \
    impact-ai-python-x86_64.zip impact-ai-python-arm64.zip impact-ai-nodejs-x86_64.zip impact-ai-nodejs-arm64.zip \
    "impact-ai-host-$number-x86_64.tar.gz" "impact-ai-host-$number-aarch64.tar.gz"; do
    [ -f "$files/$binary" ] || { echo "the release has no $binary" >&2; exit 1; }
    check "SHA-256 of $binary" bash -c 'cd "$1" && grep -F "  $2" SHA256SUMS | sha256sum --check --strict' _ "$files" "$binary"
  done
}

if [ "${VERIFY_RELEASE_FILES:-0}" = only ]; then
  verify_release_files
  echo "== verified the files of $VERSION"
  exit 0
fi

# The release as a customer pulls it. as_anyone runs a command with no credentials: no GitHub token, an empty registry
# configuration for helm and for docker's, which helm's registry client reads too, and an empty cache.
anonymous="$scratch/anonymous"
mkdir -p "$anonymous/docker" "$anonymous/chart" "$anonymous/cache"
echo '{"auths": {}}' >"$anonymous/docker/config.json"
echo '{"auths": {}}' >"$anonymous/registry.json"
as_anyone() {
  env -u GH_TOKEN -u GITHUB_TOKEN HELM_REGISTRY_CONFIG="$anonymous/registry.json" DOCKER_CONFIG="$anonymous/docker" \
    HELM_CACHE_HOME="$anonymous/cache" "$@"
}

# pull_manifest <host/repository> <tag or digest>: GET an image's manifest as a client with no credentials does, the
# registry's Bearer challenge answered with the token it gives anyone (the registry token flow ghcr.io follows).
# curl -q reads no .curlrc. When the registry refuses, says why on standard output and fails.
pull_manifest() {
  local host=${1%%/*} path=${1#*/} url status challenge realm service scope token
  local scheme=https accept=(
    -H "Accept: application/vnd.oci.image.index.v1+json" -H "Accept: application/vnd.oci.image.manifest.v1+json"
    -H "Accept: application/vnd.docker.distribution.manifest.list.v2+json"
    -H "Accept: application/vnd.docker.distribution.manifest.v2+json"
  )
  [ -z "${INSECURE_REGISTRY:-}" ] || scheme=http
  url="$scheme://$host/v2/$path/manifests/$2"
  status="$(curl -q -s -o /dev/null -D "$anonymous/headers" -w '%{http_code}' "${accept[@]}" "$url")" || status=000
  if [ "$status" = 401 ]; then
    challenge="$(tr -d '\r' <"$anonymous/headers" | grep -i '^www-authenticate: *bearer ' || true)"
    realm="$(sed -n 's/.*realm="\([^"]*\)".*/\1/p' <<<"$challenge")"
    service="$(sed -n 's/.*service="\([^"]*\)".*/\1/p' <<<"$challenge")"
    scope="$(sed -n 's/.*scope="\([^"]*\)".*/\1/p' <<<"$challenge")"
    [ -n "$realm" ] || { echo "HTTP 401 with no Bearer challenge to answer"; return 1; }
    : >"$anonymous/token.json"
    status="$(curl -q -s -o "$anonymous/token.json" -w '%{http_code}' -G "$realm" --data-urlencode "service=$service" \
      --data-urlencode "scope=${scope:-repository:$path:pull}")" || status=000
    token="$(sed -n 's/.*"token" *: *"\([^"]*\)".*/\1/p' "$anonymous/token.json")"
    if [ "$status" != 200 ] || [ -z "$token" ]; then
      echo "the registry gives no token to anyone (HTTP $status from $realm)"
      return 1
    fi
    status="$(curl -q -s -o /dev/null -w '%{http_code}' "${accept[@]}" -H "Authorization: Bearer $token" "$url")" \
      || status=000
  fi
  [ "$status" = 200 ] || { echo "HTTP $status"; return 1; }
}

verify_anonymous_pull() {
  local refused=() values="" package="$anonymous/chart/$CHART_NAME-$number.tgz" image name digest reference reason
  echo "== the release as a customer pulls it, with no credentials"
  if as_anyone helm pull "$chart" --version "$number" --destination "$anonymous/chart" ${plain[@]+"${plain[@]}"} \
    >"$anonymous/pull.txt" 2>&1 && [ -f "$package" ]; then
    echo "   ok   $chart $number"
    values="$(helm show values "$package")"
  else
    echo "   FAIL $chart $number: $(grep -v '^ *$' "$anonymous/pull.txt" | tail -n 1)" >&2
    refused+=("charts/$CHART_NAME")
    # The chart lists the images: read it as this machine can (signed in, in the release workflow), or else pull each
    # image the chart can carry by the release's tag.
    values="$(helm show values "$chart" --version "$number" ${plain[@]+"${plain[@]}"} 2>/dev/null)" || values=""
    if [ -z "$values" ]; then
      echo "        nor can this machine read the chart: each image it can carry is pulled by the tag $number" >&2
    fi
  fi
  for image in "${kit_images[@]}"; do
    name="$(published_image "$image")"
    if [ -n "$values" ]; then
      digest="$(image_digest "$image" <<<"$values")"
      [ -n "$digest" ] || continue # not in this release; the checks below say whether that is right
      reference="$root/$name@$digest"
    else
      digest="$number"
      reference="$root/$name:$number"
    fi
    if reason="$(pull_manifest "$root/$name" "$digest")"; then
      echo "   ok   $reference"
    else
      echo "   FAIL $reference: $reason" >&2
      refused+=("$name")
    fi
  done
  if [ "${#refused[@]}" -gt 0 ]; then
    {
      echo "   FAIL a customer cannot pull these packages of $VERSION without signing in:"
      printf '          %s\n' "${refused[@]/#/$root/}"
      echo "        Fix: an owner of the ${repository%%/*} organisation sets each of them to Public in its package"
      echo "        settings (the package's page on GitHub, Package settings, Change visibility), then runs"
      echo "        make verify-release VERSION=$VERSION again."
    } >&2
    exit 1
  fi
  echo "   ok   SHA-256 of $CHART_NAME-$number.tgz as anyone pulls it: $(sha256sum "$package" | cut -d ' ' -f 1)"
}

if [ "${VERIFY_ANONYMOUS_PULL:-1}" != 0 ]; then
  verify_anonymous_pull
fi

# The chart: its digest, then everything else comes from the values it carries.
helm pull "$chart" --version "$number" --destination "$scratch" ${plain[@]+"${plain[@]}"} >"$scratch/pull.txt" 2>&1 \
  || { cat "$scratch/pull.txt" >&2; exit 1; }
chart_digest="$(sed -n 's/^Digest: //p' "$scratch/pull.txt")"
[ -n "$chart_digest" ] || { echo "helm pull printed no digest for $chart $number" >&2; exit 1; }

echo "== $chart $number ($chart_digest)"
check "signature of the chart" cosign verify "$root/charts/$CHART_NAME@$chart_digest" ${who[@]+"${who[@]}"} ${registry_flags[@]+"${registry_flags[@]}"}
if [ "${VERIFY_GITHUB_ATTESTATION:-1}" != 0 ]; then
  check "build provenance of the chart" gh attestation verify "oci://$root/charts/$CHART_NAME@$chart_digest" \
    --repo "$repository" --signer-workflow "$repository/.github/workflows/release.yml"
fi

# The digests of the images are in the values of the chart, which is signed.
values="$(helm show values "$chart" --version "$number" ${plain[@]+"${plain[@]}"} 2>"$scratch/show.txt")" \
  || { cat "$scratch/show.txt" >&2; exit 1; }
# A chart may have no Java or .NET image (image_digest): it carries nothing of that language, nothing to check.
for image in "${kit_images[@]}"; do
  digest="$(image_digest "$image" <<<"$values")"
  if [ -z "$digest" ] && { [ "$image" = java ] || [ "$image" = dotnet ]; }; then
    echo "== no $image image in $VERSION"
    continue
  fi
  [ -n "$digest" ] || { echo "the chart has no digest for $image" >&2; exit 1; }
  name="$(published_image "$image")"
  echo "== $root/$name@$digest"
  check "signature of $name" cosign verify "$root/$name@$digest" ${who[@]+"${who[@]}"} ${registry_flags[@]+"${registry_flags[@]}"}
  check "signed SBOM of $name" cosign verify-attestation --type spdxjson "$root/$name@$digest" ${who[@]+"${who[@]}"} ${registry_flags[@]+"${registry_flags[@]}"}
  if [ "${VERIFY_GITHUB_ATTESTATION:-1}" != 0 ]; then
    check "build provenance of $name" gh attestation verify "oci://$root/$name@$digest" \
      --repo "$repository" --signer-workflow "$repository/.github/workflows/release.yml"
  fi
done
if [ "${VERIFY_RELEASE_FILES:-0}" = 1 ]; then
  verify_release_files
fi
echo "== verified $VERSION"
