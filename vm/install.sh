#!/bin/sh
# SPDX-License-Identifier: Apache-2.0

# impact.ai on a virtual machine: install the host package, the collector as a service and the language packages.
#
#   sudo ./install.sh --ingest-endpoint https://ingest.example.com (--key-file FILE | --key-secret NAME --region REGION)
#   sudo ./install.sh --uninstall
#
#   --ingest-endpoint URL   the ingest origin (https only)
#   --key-file FILE         the ingest key, in a file; it is copied to /etc/impact-ai/ingest-key, readable by root only,
#                           and systemd hands it to the collector service as a credential
#   --key-secret NAME       the name of the customer's own secret in AWS Secrets Manager that holds the key (as the
#   --region REGION         `reporter exchange-aws` command makes it); the collector reads it with the instance profile
#   --prefix DIR            where the package goes (default /opt/impact-ai)
#   --root DIR              install under DIR as in an image build: no user, no service is touched
#   --no-start              install and enable the service without starting it
#   --uninstall             stop and remove everything this script installed; the services that use impact-ai-run
#                           keep running as they were, and the line that starts them through it is the customer's to remove
#
# It is idempotent: a second run replaces the files and keeps the key unless a new one is given. Run it from the unpacked
# package. It changes nothing but what it lists above, and installs nothing from the network.

set -eu
here="$(cd "$(dirname "$0")" && pwd)"
prefix=/opt/impact-ai
etc=/etc/impact-ai
unitdir=/etc/systemd/system
root=""
endpoint=""
key_file=""
key_secret=""
region=""
start=1
uninstall=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --ingest-endpoint) endpoint="${2:-}"; shift 2 ;;
    --key-file) key_file="${2:-}"; shift 2 ;;
    --key-secret) key_secret="${2:-}"; shift 2 ;;
    --region) region="${2:-}"; shift 2 ;;
    --prefix) prefix="${2:-}"; shift 2 ;;
    --root) root="${2:-}"; shift 2 ;;
    --no-start) start=0; shift ;;
    --uninstall) uninstall=1; shift ;;
    -h|--help) sed -n '5,20p' "$0"; exit 0 ;;
    *) echo "install.sh: unknown option $1" >&2; exit 2 ;;
  esac
done

die() { echo "install.sh: $*" >&2; exit 2; }
at() { printf '%s%s' "$root" "$1"; }
systemd_here() { [ -z "$root" ] && [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; }

if [ "$uninstall" = 1 ]; then
  if systemd_here; then
    systemctl disable --now impact-ai-collector 2>/dev/null || true
  fi
  rm -f "$(at "$unitdir/impact-ai-collector.service")"
  rm -rf "$(at "$prefix")" "$(at "$etc")"
  if systemd_here; then
    systemctl daemon-reload || true
    if id impact-ai >/dev/null 2>&1; then userdel impact-ai 2>/dev/null || true; fi
  fi
  echo "impact.ai removed from this machine."
  exit 0
fi

[ -d "$here/bin" ] && [ -f "$here/share/collector.yaml" ] || die "run this from the unpacked host package"
if [ -n "$endpoint" ] || [ ! -f "$(at "$etc/collector.env")" ]; then
  case "$endpoint" in https://?*) ;; *) die "--ingest-endpoint: want an https origin, such as https://ingest.example.com" ;; esac
  case "$endpoint" in *[!A-Za-z0-9.:/-]*) die "--ingest-endpoint: unexpected characters" ;; esac
fi
[ -n "$key_file" ] && [ -n "$key_secret" ] && die "give the key as --key-file or as --key-secret, not both"
if [ -n "$key_secret" ]; then
  [ -n "$region" ] || die "--key-secret needs --region"
  case "$key_secret$region" in *[!A-Za-z0-9/_+=.@-]*) die "--key-secret and --region: unexpected characters" ;; esac
fi
if [ -n "$key_file" ]; then [ -r "$key_file" ] || die "--key-file: cannot read $key_file"; fi
if [ -z "$key_file" ] && [ -z "$key_secret" ] && [ ! -f "$(at "$etc/ingest-key")" ] && [ ! -f "$(at "$etc/collector.env")" ]; then
  die "give the key: --key-file FILE, or --key-secret NAME --region REGION"
fi

umask 022
dest="$(at "$prefix")"
mkdir -p "$dest" "$(at "$etc")"
for part in bin libexec share payload licenses; do
  if [ -d "$here/$part" ]; then
    rm -rf "${dest:?}/$part"
    cp -R "$here/$part" "$dest/$part"
  fi
done
chmod -R a+rX,go-w "$dest"

service_user=root
if [ -z "$root" ] && [ "$(id -u)" = 0 ] && command -v useradd >/dev/null 2>&1; then
  id impact-ai >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin impact-ai
  service_user=impact-ai
fi

# The settings that are not secret; the key never goes into this file.
env_file="$(at "$etc/collector.env")"
{
  echo "# Written by impact.ai's install.sh: settings only, never the key."
  [ -n "$endpoint" ] && echo "IMPACT_INGEST_ENDPOINT=$endpoint"
  [ -n "$key_secret" ] && { echo "IMPACT_KEY_SECRET=$key_secret"; echo "AWS_REGION=$region"; }
  echo "IMPACT_AI_PREFIX=$prefix"
  echo "IMPACT_AI_ETC=$etc"
} > "$env_file.new"
if [ -z "$endpoint" ] && [ -f "$env_file" ]; then
  # a re-run without new settings keeps the old ones
  rm -f "$env_file.new"
else
  mv "$env_file.new" "$env_file"
fi
chmod 644 "$env_file"

credential_line=""
if [ -n "$key_file" ]; then
  umask 077
  cp "$key_file" "$(at "$etc/ingest-key")"
  chmod 600 "$(at "$etc/ingest-key")"
  umask 022
fi
if [ -f "$(at "$etc/ingest-key")" ]; then
  credential_line="LoadCredential=ingest-key:$etc/ingest-key"
fi

if [ -n "$root" ] || [ -d "$(dirname "$(at "$unitdir")")" ] || systemd_here; then
  mkdir -p "$(at "$unitdir")"
  cat > "$(at "$unitdir/impact-ai-collector.service")" <<UNIT
[Unit]
Description=impact.ai collector
Documentation=https://github.com/Impact-AI/impact-ai
After=network-online.target
Wants=network-online.target

[Service]
User=$service_user
EnvironmentFile=$etc/collector.env
$credential_line
ExecStart=$prefix/libexec/impact-ai-collector
Restart=on-failure
RestartSec=30
MemoryHigh=64M
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX

[Install]
WantedBy=multi-user.target
UNIT
fi

if systemd_here; then
  systemctl daemon-reload
  if [ "$start" = 1 ]; then systemctl enable --now impact-ai-collector; else systemctl enable impact-ai-collector; fi
fi
echo "impact.ai installed in $dest. Start a service through it: $prefix/bin/impact-ai-run --service-name NAME -- COMMAND"
