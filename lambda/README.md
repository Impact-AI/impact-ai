<!-- SPDX-License-Identifier: Apache-2.0 -->

# AWS Lambda: the Python layer

A release attaches this layer, and the Node.js layer, to its GitHub release; publishing layer versions to AWS regions is a
step of its own (below).
This directory builds a Lambda layer that traces Python functions the way the image
traces Python workloads, with one change to a function: the layer, and
`AWS_LAMBDA_EXEC_WRAPPER=/opt/impact-ai-instrument` with the kit's environment variables
([`environment.json`](environment.json)).

* **What the layer holds.** `make lambda-layers` builds one archive per architecture from the payload the Python image
  carries ([`build_layer.py`](build_layer.py)): the wrapper, the package's start, the payload, its licenses and an SPDX
  SBOM, laid out under `/opt/impact-ai`, so a function sees none of the layer's packages unless the package starts. The
  archive is built the same way twice from the same inputs, and `build/lambda/SIZES.md` sets it against Lambda's limits.
* **How it runs.** The wrapper puts the layer's start first on `PYTHONPATH`; the package starts before the runtime loads
  the function, wraps its handler, and sends what it holds at the end of each invocation, waiting a bounded time. It
  stands down beside another tracer's Lambda wrapper, and whatever happens, the function runs and returns as it would
  without the layer ([`aws_lambda.py`](../python/src/impact_instrumentation/aws_lambda.py)).
* **How it is tested.** `make test-lambda` runs the layer in AWS's Lambda images for Python 3.11 to 3.14 under their
  Runtime Interface Emulator: Bedrock spans with the function's resource, fail open, stand-down. `make lambda-timings`
  measures cold starts and invocations with and without the layer.

## Releasing the layer

* **In a release.** `make release` builds the Python and Node.js layers for both architectures beside the images
  (`lambda/build_layer.py`, `lambda/build_nodejs_layer.py`, checked for internal details like an image), and a layer that
  cannot be built stops the release before anything is pushed. The GitHub release attaches `impact-ai-python-<arch>.zip`
  and `impact-ai-nodejs-<arch>.zip` for `x86_64` and `arm64`, a bill of materials for each, listed in `SHA256SUMS`, which
  the release workflow signs with cosign; GitHub records their build provenance with the other files. The archives are
  the same ones `make lambda-layers` builds.
* **In AWS regions.** A layer version belongs to an account and a region, so it has to be published there with that
  account's credentials: `scripts/publish-lambda-layer.sh --version X.Y.Z --regions eu-west-1,us-east-1` shows what it would
  do, and `--apply` publishes `impact-ai-python-<arch>` and `impact-ai-nodejs-<arch>` for both architectures after it has
  checked the signature of `SHA256SUMS` against the release workflow and the SHA-256 of each archive. `--public` also lets any AWS account use the
  versions. It never changes or deletes a version. This kit's pipeline holds no AWS credentials: whoever owns the account
  that is to publish runs this once per release and region, from a shell signed in to that account.
* **What a customer then adds** is in [`environment.json`](environment.json): the layer's ARN for the function's
  architecture and region, and `AWS_LAMBDA_EXEC_WRAPPER=/opt/impact-ai-instrument` with the kit's environment variables.
