# AWS Lambda

A function on a managed Python or Node.js runtime is covered by one change to the function's own infrastructure code: the
layer for its runtime and architecture, the wrapper setting, and the export settings. Nothing in the account is changed
by Impact AI, and the change survives every deploy because it is part of the source.

| | Python | Node.js |
|---|---|---|
| Runtimes | Python 3.11 to 3.14 | Node.js 22 and 24 |
| Layer | `impact-ai-python-<architecture>.zip` | `impact-ai-nodejs-<architecture>.zip` |
| Architectures | x86_64, arm64 | x86_64, arm64 |
| Start setting | `AWS_LAMBDA_EXEC_WRAPPER=/opt/impact-ai-instrument` | the same |
| Libraries traced | those of the Python qualification | those of the Node.js qualification (OpenAI and Anthropic SDKs, CommonJS and, where the matrix proved it, ES modules) |

Both layers hold the same wrapper, byte for byte, so a function in one language adds the same lines in any tool, and
the two layers can be attached together. Each release attaches both, for both architectures and with a bill of materials
each, to its [GitHub release](https://github.com/Impact-AI/impact-ai/releases), listed in the signed `SHA256SUMS`;
`scripts/publish-lambda-layer.sh` publishes them as layer versions in your account's regions
([releasing the layer](../lambda/README.md#releasing-the-layer)).

## What the change adds

```
AWS_LAMBDA_EXEC_WRAPPER     = /opt/impact-ai-instrument
OTEL_EXPORTER_OTLP_ENDPOINT = https://<your ingest>
IMPACT_API_KEY_SECRET       = <the ARN of your secret>
```

and the layer, and one permission for the function's role: `secretsmanager:GetSecretValue` on that one secret (and
`kms:Decrypt` if the secret uses a key you manage). The variables take at most 512 bytes of Lambda's 4 KB
(`lambda/environment.json`, counted at their longest). The function's configuration names the secret and never holds the
key.

**The ingest key.** The layer reads the key from your own secret once, when the function starts (init), and keeps it in
the process: it is in no environment variable, so neither the function nor a process it starts can read it from there,
and it is in no log line and no setup report. The secret is the one `reporter exchange-aws` makes (below); the layer reads
the `ingest-key` of its JSON, or the whole value when it is an Impact AI key you stored yourself. `IMPACT_API_KEY_SECRET`
is the secret's name (in the function's region) or its ARN (in the region the ARN names). The read is one signed
Secrets Manager call (SigV4, with the credentials Lambda gives the function's role; no AWS SDK is loaded), bounded to two
seconds in all (`IMPACT_LAMBDA_KEY_TIMEOUT_MS`) with one more try for a failed connection or a 5xx. A function in a private
network needs outbound HTTPS to Secrets Manager (a NAT or the `com.amazonaws.<region>.secretsmanager` endpoint;
`AWS_ENDPOINT_URL_SECRETS_MANAGER` points the read at an endpoint of your own).

Whatever fails, the function runs and returns as it would without the layer: if the secret cannot be read (no permission,
no such secret, no route, no key in it yet), the layer writes one line to the function's log that names the reason and no
value, and the spans go out without a key, which ingest refuses with 401: the row on impact.ai reads it as a key it cannot
use. A function with no `IMPACT_API_KEY_SECRET` takes the key from the standard `OTEL_EXPORTER_OTLP_HEADERS` setting
(`authorization=Bearer%20<key>`) as before; use that to try a function, not for one whose configuration or infrastructure
code others can read.

### Make the key

The key command for the AWS targets makes the key on your machine and keeps it in a Secrets Manager secret of your own
account; it prints the secret's ARN, which is what `IMPACT_API_KEY_SECRET` takes. The command impact.ai shows for the
product, account and region is:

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

## How the Node.js layer runs

1. The wrapper puts the layer's `lambda/start.js` first in `NODE_OPTIONS`. The start takes it out again before anything
   of the function loads, so the function and the processes it starts see the `NODE_OPTIONS` they were given.
2. The package stands down beside another tracer's Lambda wrapper (Datadog, New Relic, Lumigo, AWS's OpenTelemetry
   layer): a function has one wrapper. Otherwise it starts like the image's preload, told where the function is, so that
   the application's packages and its module system are read from the function.
3. The runtime loads the layer's `lambda/handler.mjs` instead of the function's module. It loads the function's own
   module the way the runtime would (CommonJS by `require`, an ES module by `import`, from the same file, at the same
   time, during init), restores `_HANDLER` to the function's own setting, and exports the function's handler wrapped.
   A load error of the function's own is the function's own error. A handler that is `async`, takes a callback, or is a
   streaming handler keeps its arity and its marks.
4. Lambda freezes the environment between invocations, so a request that is in flight then goes nowhere. At the end of
   each invocation the package sends the spans and the setup report it holds, and waits at most `IMPACT_LAMBDA_FLUSH_MS`
   (200 ms by default, never into the last 50 ms of the invocation's time). What is not sent by then goes out with the
   next invocation. After one wait runs out, invocations stop waiting until a send succeeds again: an ingest that cannot
   be reached costs one invocation 200 ms, not every one.

Whatever fails, the handler runs and returns as it would without the layer.

The Node.js layer reads the secret in `lambda/handler.mjs`, which the runtime loads during init: it waits for the read
(top-level `await`, which Lambda's init phase supports) before it loads the function's own module, so the key is in place
before the first invocation. The Python layer reads it in `start()` before the package starts.

## Limits

A function is limited to five layers and 250 MB unpacked: `make lambda-layers` writes `build/lambda/SIZES.md` and
`SIZES-nodejs.md` with the room each archive leaves. The Node.js layer is about 6 MB unpacked. A function packaged as a
container image takes the same package with a Dockerfile line that copies the layer's files into the image; a function
on a custom (`provided`) runtime or another language is not covered.

## Cold start and invocation

`scripts/lambda_timings.py` measures a function with and without the layer: init added at the median and the 95th percentile
over 30 cold starts, an invocation with one model call (the export included) at the 95th percentile, and memory. It runs
under the Runtime Interface Emulator (`rie`, `make lambda-timings`), on Lambda in a test account (`aws`, with
`--secret-arn` so that the layer side reads its key from a secret) and, for Node.js, on one machine with no container and no
AWS (`local`: a stand-in for the runtime, the layer unpacked as `/opt`, the key read from a Secrets Manager stub). The
figures proposed for the budget are +300 ms at the median and +600 ms at the 95th percentile of init on Python, +200 ms and
+400 ms on Node.js, and +25 ms at the 95th percentile of an invocation. Measured so far, on one shared machine under load
(a Ryzen 7 3700X, 16 threads, load average 22 to 35), not on Lambda: Node.js 24, 30 cold starts a side and 20 invocations
after each, init added +488 ms at the median and +1,481 ms at the 95th percentile of the wall clock (the machine's load
moves these), +266 ms and +377 ms of CPU time, an invocation +3.3 ms at the 95th percentile, memory +20.3 MiB. Those CPU
figures are over the proposed Node.js init budget, so the first measurement on Lambda decides whether the budget or the layer
changes. The secret's read costs little of that: about +12 ms of CPU on Node.js (an interleaved comparison of 14 cold starts
a side, with and without the secret named) and, on Python, +37 ms of CPU and +45 ms of wall clock at the median (+67 ms at
the 95th percentile) over 30 cold interpreters against a TLS stub on the loopback, plus the round trip to Secrets Manager,
which is the one number these runs do not have.

## Verified here, and not

The layer's wrapper, start and handler run under a stand-in for the runtime in `python/tests/unit/test_lambda_nodejs_wrapper.py`
(CommonJS, ES module, object and directory handlers, callbacks, errors, the bounded send, stand-down), and the same
checks run in AWS's own images under the Runtime Interface Emulator with `make test-lambda`. Neither is a function in
a customer's account.

The secret's read has its own tests (`python/tests/unit/test_aws_secret.py`, `python/tests/unit/test_lambda_secret_layer.py`
and `nodejs/tests/unit/aws-secret.test.js`): the SigV4 signature against the published `get-vanilla` vector of AWS's
signature test suite and against a second implementation written from the service's side, the secret's shapes, the bound
(an endpoint that never answers), the failures (none names a value) and, through the layer's wrapper in a real interpreter,
the spans arriving with the key while no environment variable of the function holds it. Not run: Secrets Manager itself
(its signature check, its error documents and its latency), a function's role with and without the permission, and
`reporter exchange-aws` against an account. Those need an AWS account: the first run of `scripts/lambda_timings.py aws
--secret-arn ...` in a test account, and one `exchange-aws` there, prove them.
