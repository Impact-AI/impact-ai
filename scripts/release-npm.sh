#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0

# Publish the setup command (setup/) to npm as @impactai/setup at the release's version, then check it the way a
# developer's `npx @impactai/setup` gets it: on the registry, with npm's signature and the provenance of this run.
#
#   VERSION=v0.4.0 make release-npm
#
# npm's trusted publishing signs it in, with no token: npm accepts a publish of @impactai/setup only from the workflow
# release.yml of the public repository, Impact-AI/impact-ai, in its environment npm (the package's trusted publisher on
# npmjs.com), and attaches the provenance of the run. That needs npm 11.5.1 or later and the job's id-token permission.
# The package is a copy of setup/ with the release's version in its package.json; setup/ itself keeps 0.0.0-dev, as the
# chart does. A version with a pre-release part (v0.4.0-rc1) goes to the dist-tag next, so that `npx @impactai/setup`
# keeps the latest final version. A version already on npm is not published again, so the job can be re-run after a
# check failed.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=scripts/names.sh
source scripts/names.sh

PACKAGE=@impactai/setup

die() {
  echo "release-npm: $*" >&2
  exit 1
}

GITHUB_REPOSITORY="${GITHUB_REPOSITORY:-}"
[ -n "$GITHUB_REPOSITORY" ] ||
  die "refusing to publish from outside GitHub Actions: $PACKAGE is published by the release workflow of $RELEASE_REPOSITORY alone"
[ "${GITHUB_REPOSITORY,,}" = "${RELEASE_REPOSITORY,,}" ] ||
  die "refusing to publish from $GITHUB_REPOSITORY: $PACKAGE is published by the release workflow of $RELEASE_REPOSITORY alone, on a tree that scripts/publish-public.sh put there"
version="${VERSION:-}"
version="${version#v}"
[[ "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$ ]] ||
  die "VERSION '${VERSION:-}' is not vX.Y.Z or vX.Y.Z-<pre-release>"
[ "$(node -p 'require("./setup/package.json").name')" = "$PACKAGE" ] || die "setup/package.json does not name $PACKAGE"
npm_version="$(npm --version)"
node -e '
  const [major, minor, patch] = process.argv[1].split(/[.-]/u).map(Number);
  process.exit(major > 11 || (major === 11 && (minor > 5 || (minor === 5 && patch >= 1))) ? 0 : 1);
' "$npm_version" || die "npm $npm_version cannot publish with trusted publishing: it needs 11.5.1 or later"
tag=latest
[[ "$version" != *-* ]] || tag=next

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
on_npm() { [ "$(npm view "$PACKAGE@$version" version 2>/dev/null)" = "$version" ]; }

if on_npm; then
  echo "== $PACKAGE@$version is on npm already: nothing is published again"
else
  echo "== publish $PACKAGE@$version to the dist-tag $tag"
  cp -R setup "$work/package"
  (cd "$work/package" && npm pkg set "version=$version" && npm publish --access public --tag "$tag")
fi

# npm takes a few minutes to show a new package version: wait up to 15 minutes for it
echo "== check $PACKAGE@$version the way npx gets it"
for attempt in $(seq 1 "${NPM_WAIT_ATTEMPTS:-60}"); do
  on_npm && break
  [ "$attempt" -lt "${NPM_WAIT_ATTEMPTS:-60}" ] || die "$PACKAGE@$version is not on npm after the publish"
  sleep "${NPM_WAIT_SECONDS:-15}"
done
[ "$(npm view "$PACKAGE@$version" dist.attestations.provenance.predicateType)" = "https://slsa.dev/provenance/v1" ] ||
  die "$PACKAGE@$version has no provenance on npm"
mkdir "$work/check"
cd "$work/check"
npm init --yes >/dev/null
npm install --ignore-scripts --no-audit --no-fund "$PACKAGE@$version"
npm audit signatures
[ "$(node_modules/.bin/impact-ai-setup --version)" = "$version" ] ||
  die "the installed command does not say it is $version"
echo "$PACKAGE@$version is on npm (dist-tag $tag), signed, with the provenance of this run"
