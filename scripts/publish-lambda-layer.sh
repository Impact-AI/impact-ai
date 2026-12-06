#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0

# Publish the Python and Node.js layers for AWS Lambda of a release as layer versions in AWS regions of an account.
#
#   scripts/publish-lambda-layer.sh --version 0.4.0 --regions eu-west-1,us-east-1            what it would do, nothing is run
#   scripts/publish-lambda-layer.sh --version 0.4.0 --regions eu-west-1,us-east-1 --apply    publish with the credentials of the shell
#   ... --public                                                                              also let every AWS account use the versions
#
# A release attaches the layers to its GitHub release, one archive per language and architecture
# (impact-ai-python-x86_64.zip, impact-ai-python-arm64.zip, impact-ai-nodejs-x86_64.zip and impact-ai-nodejs-arm64.zip)
# with its bill of materials, listed in SHA256SUMS, which the release workflow signs. This script takes those files
# (--files <directory>, or it downloads them with the GitHub CLI), checks the signature of SHA256SUMS against the release
# workflow's identity and the SHA-256 of each archive, and only then publishes a layer version of each in each region
# with `aws lambda publish-layer-version`: the layers `impact-ai-python-<arch>`, for Python 3.11 to 3.14, and
# `impact-ai-nodejs-<arch>`, for Node.js 22 and 24 (what each layer is built and tested for), licensed Apache-2.0.
#
# Without --apply nothing is verified against AWS and nothing is created: it prints the commands. With --apply it needs
# the AWS CLI signed in to the account that is to own the layers (AWS_PROFILE, or the environment's credentials); it prints
# the account it will publish to before the first call and stops when it cannot read it. --public adds a permission that
# lets any AWS account use a version (`lambda:GetLayerVersion` to `*`); leave it out to keep the layers to your own account,
# or add the accounts yourself with `aws lambda add-layer-version-permission`. A version of a layer is never changed or
# deleted by this script: a new release publishes new versions. The ARNs it made are written to
# <files>/layer-versions.json.
#
# Needs cosign and sha256sum, and gh when it has to download. REPOSITORY (default Impact-AI/impact-ai) names
# the repository whose release workflow signed the files.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=scripts/names.sh
source scripts/names.sh

die() {
  echo "publish-lambda-layer: $*" >&2
  exit 1
}

version="" regions="" files="" apply=0 public=0
while [ $# -gt 0 ]; do
  case "$1" in
    --version) version="${2:?--version needs a value}"; shift 2 ;;
    --regions) regions="${2:?--regions needs a value}"; shift 2 ;;
    --files) files="${2:?--files needs a directory}"; shift 2 ;;
    --apply) apply=1; shift ;;
    --public) public=1; shift ;;
    -h | --help) sed -n '3,28p' "$0"; exit 0 ;;
    *) die "unknown argument '$1' (see --help)" ;;
  esac
done
number="${version#v}"
[[ "$number" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$ ]] || die "--version is X.Y.Z (or X.Y.Z-rc1), got '$version'"
tag="v$number"
[ -n "$regions" ] || die "--regions is a comma-separated list, for example eu-west-1,us-east-1"
IFS=, read -r -a region_list <<<"$regions"
for region in "${region_list[@]}"; do
  [[ "$region" =~ ^[a-z]{2}(-[a-z]+)+-[0-9]+$ ]] || die "'$region' is not an AWS region name"
done
repository="${REPOSITORY:-$RELEASE_REPOSITORY}"
identity="https://github.com/$repository/.github/workflows/release.yml@refs/tags/$tag"
files="${files:-build/lambda-release/$tag}"

if [ ! -s "$files/SHA256SUMS" ]; then
  mkdir -p "$files"
  gh release download "$tag" --repo "$repository" --dir "$files" \
    --pattern 'impact-ai-python-*' --pattern 'impact-ai-nodejs-*' --pattern SHA256SUMS --pattern SHA256SUMS.sigstore.json
fi
[ -s "$files/SHA256SUMS.sigstore.json" ] || die "$files has no SHA256SUMS.sigstore.json: the layer is published only from a signed release"

echo "== verify the files of $tag"
cosign verify-blob "$files/SHA256SUMS" --bundle "$files/SHA256SUMS.sigstore.json" \
  --certificate-identity "$identity" --certificate-oidc-issuer https://token.actions.githubusercontent.com
(cd "$files" && sha256sum --check --ignore-missing --quiet SHA256SUMS)

archs=(x86_64 arm64)
languages=(python nodejs)
for language in "${languages[@]}"; do
  for arch in "${archs[@]}"; do
    archive="impact-ai-$language-$arch.zip"
    [ -s "$files/$archive" ] || die "$files has no $archive"
    grep -q " $archive\$" "$files/SHA256SUMS" || die "$archive is not listed in SHA256SUMS, so it is not part of the signed release"
  done
done

run() {
  if [ "$apply" = 1 ]; then
    "$@"
  else
    printf '   would run:'
    printf ' %q' "$@"
    printf '\n'
  fi
}

if [ "$apply" = 1 ]; then
  echo "== publishing to AWS account $(aws sts get-caller-identity --query Account --output text)"
else
  echo "== dry run: nothing is published (add --apply)"
fi

results="$files/layer-versions.json"
echo "[" >"$results.new"
separator=""
for region in "${region_list[@]}"; do
  for language in "${languages[@]}"; do
    case "$language" in
      python) runtimes=(python3.11 python3.12 python3.13 python3.14) name=Python ;;
      nodejs) runtimes=(nodejs22.x nodejs24.x) name=Node.js ;;
    esac
    for arch in "${archs[@]}"; do
      layer="impact-ai-$language-$arch"
      echo "== $layer in $region"
      description="impact.ai auto-instrumentation for $name on AWS Lambda $number ($arch)"
      arn="not published (dry run)"
      if [ "$apply" = 1 ]; then
        out="$(aws lambda publish-layer-version --region "$region" --layer-name "$layer" --description "$description" \
          --license-info Apache-2.0 --zip-file "fileb://$files/$layer.zip" \
          --compatible-runtimes "${runtimes[@]}" \
          --compatible-architectures "$arch" --output json)"
        arn="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["LayerVersionArn"])' <<<"$out")"
        layer_version="${arn##*:}"
        echo "   published $arn"
        if [ "$public" = 1 ]; then
          aws lambda add-layer-version-permission --region "$region" --layer-name "$layer" --version-number "$layer_version" \
            --statement-id public --action lambda:GetLayerVersion --principal '*' --output json >/dev/null
          echo "   public: any AWS account may use it"
        fi
      else
        run aws lambda publish-layer-version --region "$region" --layer-name "$layer" --description "$description" \
          --license-info Apache-2.0 --zip-file "fileb://$files/$layer.zip" \
          --compatible-runtimes "${runtimes[@]}" --compatible-architectures "$arch"
        if [ "$public" = 1 ]; then
          run aws lambda add-layer-version-permission --region "$region" --layer-name "$layer" --version-number '<the new version>' \
            --statement-id public --action lambda:GetLayerVersion --principal '*'
        fi
      fi
      printf '%s  {"region": "%s", "layer": "%s", "version": "%s", "arn": "%s"}\n' "$separator" "$region" "$layer" "$number" "$arn" >>"$results.new"
      separator=","
    done
  done
done
echo "]" >>"$results.new"
mv "$results.new" "$results"
echo "== the versions are in $results"
