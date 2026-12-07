# Amazon ECS and Fargate

A service on ECS or Fargate is covered by a change to its task definition, in the tool that makes the task definition:
no agent runs on the host and no privileged container is needed. The change adds two containers and a volume, and the
application container gains its start settings.

| Added | What it does |
|---|---|
| `impact-ai-init` (not essential) | Copies the language package from the kit's image into the shared volume `impact-ai` and exits. It runs as root because ECS creates the volume owned by root; its root file system is read-only and it has no capability. The payload's files are readable by every user, so the application runs as whoever it runs as. |
| `impact-ai-collector` (not essential) | The core OpenTelemetry Collector image the chart's gateway runs, pinned by digest, with the kit's configuration in its environment (`--config=env:IMPACT_COLLECTOR_CONFIG`). It listens on `127.0.0.1:4318`, holds the ingest key (from ECS `secrets`), and adds `cloud.*` and `aws.ecs.*` placement to everything it forwards. 0.1 vCPU and 64 MiB requested. |
| The application container | The volume mounted read-only at `/impact-ai`; `PYTHONPATH` (Python) or `NODE_OPTIONS=--require ...` (Node.js), with the application's own value kept; `IMPACT_OTLP_ENDPOINT=http://localhost:4318`; `service.name` in `OTEL_RESOURCE_ATTRIBUTES`; and a `dependsOn` that waits for the init container and starts after the collector. |

The task execution role needs one more permission: `secretsmanager:GetSecretValue` on the one secret (and `kms:Decrypt`
if the secret uses a key you manage). The application container's environment holds no key.

## Steps

1. Make the key in your own account. The command impact.ai shows for the product, account and region is:

   <!-- key command: the same block in aws-lambda.md, aws-ecs.md and virtual-machines.md (chart/tests/test_key_command_docs.py) -->

   ```sh
   (
     set -eu
     version=<kit version>   # the release your page pins, for example 0.4.1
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

2. Write the change for your tool from the manifest (`ecs/pattern.json`; every form says the same):

   ```sh
   scripts/render_ecs.py fragment --format terraform|cloudformation|json --language python \
     --app-container ranker --service ranker --family ranker --secret-arn <the ARN> \
     --ingest-endpoint https://<ingest> --version <kit release> --region eu-west-1 \
     --account-id <account> --cluster-arn <cluster ARN> [--launch-type EC2] [--libc musl] [--existing PYTHONPATH=...]
   scripts/render_ecs.py patch task-definition.json ...   # a task definition document, patched
   ```

3. Merge it in your own pipeline. Removing the change from the source removes everything: delete the secret with your
   stack, and revoke the key in Impact AI if you wish.

## What it needs and what it does to the task

The collector and the application share the task's network (`awsvpc`), which is why `localhost` works. The collector
binds the loopback address only. If the collector stops, the application runs and exports into nothing (the package
gives up after two seconds a batch); if the init container fails, the application waits on its `dependsOn` condition,
so use a `SUCCESS` condition you accept for your service.

## Verified here, and not

`scripts/render_ecs.py` and the collector's configuration are tested in `chart/tests/test_ecs_pattern.py` against a real
collector (the configuration read from the environment, placement added, the key sent, an application's own value kept).
The containers run together under the container engine in `python/tests/image/test_ecs_pattern.py`. Neither ran on ECS:
the volume's ownership, Fargate's behaviour with `dependsOn` and the `secrets` form `<arn>:ingest-key::` are as AWS
documents them and are first proven by the person who runs a service on a cluster. The infrastructure code it writes
is held to the tools' own validators by `scripts/validate_ecs_iac.py` (`chart/tests/test_ecs_iac.py` runs it where the tools
are installed): `cfn-lint` 1.61.0 passes a complete task definition made of the CloudFormation form for Python and Node.js,
Fargate and EC2, glibc and musl; `terraform` 1.13.5 parses the Terraform form and plans its `locals`, whose two
`jsonencode` values are the JSON form's containers and additions. Not run: Terraform against the AWS provider's schema (the
provider is not installable where this was checked), `cdk synth`, and a task definition registered with ECS.
