# Virtual machines

A service on a Linux virtual machine is covered by the host package: a collector service on `127.0.0.1`, the language
packages, and a launcher the service starts through. Put the package in the image or the launch template that makes the
machines (cloud-init user data, Packer, Ansible or Terraform), so that a replaced machine has it too.

Each release attaches the package for `x86_64` and `aarch64` Linux with systemd and glibc to its GitHub release:
`impact-ai-host-<version>-<arch>.tar.gz`, with a bill of materials, listed in the signed `SHA256SUMS`
(`scripts/build_host_package.py` builds it). Everything the installer needs is in the archive: it takes nothing from the
network. To fetch it and check it against the release:

```sh
version=<kit version>   # the release your page pins, for example 0.4.0
arch=$(uname -m)        # x86_64 or aarch64
base=https://github.com/Impact-AI/impact-ai/releases/download/v$version
curl -fsSLO "$base/impact-ai-host-$version-$arch.tar.gz" -O "$base/SHA256SUMS"
grep " impact-ai-host-$version-$arch.tar.gz\$" SHA256SUMS | sha256sum -c
```

## The key

The key is made once for the product, account and region, with your own AWS credentials, in AWS CloudShell or in your
shell. The command impact.ai shows is:

<!-- key command: the same block in aws-lambda.md, aws-ecs.md and virtual-machines.md (chart/tests/test_key_command_docs.py) -->

```sh
(
  set -eu
  version=<kit version>   # the release your page pins, for example 0.4.0
  os=$(uname -s | tr '[:upper:]' '[:lower:]')   # linux or darwin
  arch=$(uname -m); case "$arch" in x86_64) arch=amd64 ;; aarch64) arch=arm64 ;; esac
  file=reporter-$os-$arch
  base=https://github.com/Impact-AI/impact-ai/releases/download/v$version
  cd "$(mktemp -d)"
  curl -fsSLO "$base/$file" -O "$base/SHA256SUMS"
  grep " $file\$" SHA256SUMS >check.txt
  if command -v sha256sum >/dev/null; then sha256sum -c check.txt; else shasum -a 256 -c check.txt; fi
  chmod +x "$file"
  IMPACT_INSTALL_TOKEN=<install token> "./$file" exchange-aws --ingest-endpoint https://<ingest> --product-id <product> \
    --secret-name impact-ai/ingest --region <region>
)
```

Run it with your own AWS credentials, in AWS CloudShell or in your shell. It downloads the reporter for your machine
(`reporter-linux-amd64`, `reporter-linux-arm64`, `reporter-darwin-amd64` or `reporter-darwin-arm64`) from the GitHub
release of the kit version your page pins, checks it against the release's `SHA256SUMS` (which the release workflow
signs: `SHA256SUMS.sigstore.json`, see the [release notes](https://github.com/Impact-AI/impact-ai/releases)
for the `cosign verify-blob` command), and runs `reporter exchange-aws`. The install token is valid for 15 minutes and for
one use. The key is made on your machine and stored in a Secrets Manager secret of your own account, which the command
creates; Impact AI receives only its hash. The account comes from your credentials (`sts:GetCallerIdentity`), the region
from `--region`. The credentials need `secretsmanager:CreateSecret`, `GetSecretValue`, `PutSecretValue` and
`DeleteSecret` on that one secret. A profile that signs in with single sign-on: `aws configure export-credentials
--format env` first. The command prints the secret's ARN (`secret-arn`) and, for an ECS task definition, the `secrets`
value for the key (`value-from`).

The instance profile of the machines then needs `secretsmanager:GetSecretValue` on that one secret (and `kms:Decrypt` if
the secret uses a key you manage): the installer's `--key-secret` below reads the secret with it, and the key is never in
a file you wrote.

## Install

```sh
tar xzf impact-ai-host-<version>-x86_64.tar.gz && cd impact-ai-host-<version>-x86_64
# the key in a file that only root can read (systemd hands it to the collector as a credential) ...
sudo ./install.sh --ingest-endpoint https://<ingest> --key-file /root/impact-ingest-key
# ... or in your own Secrets Manager secret, read with the instance profile
sudo ./install.sh --ingest-endpoint https://<ingest> --key-secret impact-ai/ingest --region eu-west-1
```

`install.sh --uninstall` removes everything it installed. The services you started through the launcher keep running as
they were; the line that starts them through it is yours to remove. The collector service runs as its own user with
`NoNewPrivileges`, a read-only file system and `MemoryHigh=64M`. On an EC2 instance it reads `host.id`, the account and
the region from the instance metadata service (IMDSv2) when it starts; elsewhere it reports none.

## Start a service through the launcher

```
ExecStart=/opt/impact-ai/bin/impact-ai-run --service-name ranker -- /usr/bin/python3 /srv/ranker/app.py
ExecStart=/opt/impact-ai/bin/impact-ai-run --service-name ranker --language python -- /usr/bin/gunicorn app:app
```

The launcher sets what the Operator sets for a pod (`PYTHONPATH` or `NODE_OPTIONS`, the collector's address, the service
name), keeping the service's own values, and runs the command in its place. A language it does not know, or a package that
is not there, runs the command as it was. OpenTelemetry's Injector, which can start a Node.js service without a change to
its command and leaves Python off by default, is not part of this package.

## Verified here, and not

`chart/tests/test_host_package.py` builds the package with a real collector release, installs it into a staging root and
checks the files, their modes, that the key is in no readable file, the refusals and the uninstall; it runs the
collector service's start script against a real collector and a stand-in for the metadata service; and it runs a real
Node.js service through the launcher into the collector and a local ingest. Not run: a systemd that starts the unit
(the unit file is written and read, not started), an instance profile, Amazon Linux 2023 and Ubuntu 22.04 and 24.04
machines, and the signed deb and rpm packages, which are not built.
