# Impact AI release action

This folder is the one source of the release action. It is published with the rest of this repository, and its releases
carry tags of their own, `release-action/vX.Y.Z`, so that a repository using it sees only the action's releases.

A GitHub Action that runs the release steps of an [impact.ai](https://impact.ai) agent on Azure, from your own repository
and your own workflow. impact.ai proposes the agent's definition in a pull request in your repository; after your team
merges it, this action deploys one immutable version to your Azure, runs the kept checks against it, and publishes a
content-free confirmation that impact.ai reads.

Your workflow file stays yours and short: it keeps its triggers, its GitHub environment, its permissions and the Azure
login. This action holds the steps in between, and fixes arrive as a new version that Dependabot proposes as a pull
request.

## What it does

The action has two kinds, chosen with the input `kind`. Both write one check run, `impact.ai / release confirmed`, on the
commit that was released, with a content-free confirmation that impact.ai reads. Neither holds an Azure credential or a
secret of impact.ai's, and neither commits to your repository.

**Kind `agent`** (the default) releases an agent that impact.ai prepared. impact.ai proposes the agent's definition in a pull
request in your repository (`agent/`, with the release marker `agent/release.json`); your team reviews and merges it.

* In **Development**, a push to the branch `development` runs your workflow `.github/workflows/azure-development.yml` (the
  names are the ones Production checks a promotion against). The
  action reads the Azure ids for the environment, works out from the earlier attempts of the run whether this attempt may
  write a version, and, after your Azure login, fetches the private check inputs, writes one immutable version of the agent
  to your Azure project, runs the kept checks against it, keeps the bundle, and publishes the confirmation. A check that
  finds something, or cannot be examined, stops the release before any receipt exists. A kept check is one customer
  message, or a conversation of up to three, each sent after the agent answered the one before; a conversation that does
  not reach its last message cannot be examined. Only its outcome and how many messages were sent reach impact.ai.
* In **Production**, a push to the branch `production` runs `.github/workflows/azure-production.yml`. Production releases only
  what was reviewed: the pin `releases/production.json` names a successful Development run and the bundle it kept (a
  promotion), or an earlier Production release (a rollback). The action verifies the pin, that run and every field of its
  receipt against the pin before it gets any Azure authority, and then releases exactly that bundle.
* A re-run of a failed job writes a version again only when the earlier attempt's phase record, or failing that GitHub's own
  record of its steps, shows that no earlier attempt started to write one. After any doubt it only reads and adopts what
  exists (`reconcile`), and never writes.

**Kind `application`** is for an application made from Agent on Azure 0.2.0, whose own workflow builds both images and
deploys them. The action only names and confirms: it never deploys. See [An application](#an-application).

## Use it

impact.ai's setup offers both workflow files and `dependabot.yml` prefilled, with the current version pinned. Each is
one link that opens GitHub's new-file page on the right branch; where the default branch is protected, committing there
opens a pull request. The same files are in the starter you copy from impact.ai.

A job calls the action in up to four steps, in this order:

```yaml
    steps:
      - uses: actions/checkout@<commit> # vX.Y.Z
        with:
          persist-credentials: false
      - id: prepare
        uses: Impact-AI/impact-ai/release-action@<full commit sha> # release-action/vX.Y.Z
        with:
          environment: development
          mode: prepare
      - uses: azure/login@<commit> # vX.Y.Z
        with:
          client-id: ${{ steps.prepare.outputs.client-id }}
          tenant-id: ${{ steps.prepare.outputs.tenant-id }}
          subscription-id: ${{ steps.prepare.outputs.subscription-id }}
      - name: Deploy and verify one immutable version
        if: steps.prepare.outputs.release-mode == 'deploy'
        uses: Impact-AI/impact-ai/release-action@<full commit sha> # release-action/vX.Y.Z
        with:
          environment: development
          mode: deploy
      - name: Reconcile an earlier attempt without writing a version
        if: steps.prepare.outputs.release-mode == 'reconcile'
        uses: Impact-AI/impact-ai/release-action@<full commit sha> # release-action/vX.Y.Z
        with:
          environment: development
          mode: reconcile
      - if: always()
        uses: Impact-AI/impact-ai/release-action@<full commit sha> # release-action/vX.Y.Z
        with:
          environment: development
          mode: finish
```

## Inputs

| Input | Required | Meaning |
|---|---|---|
| `environment` | yes | `development` or `production`: the job's GitHub environment, Development or Production. |
| `mode` | yes | `prepare`, `deploy`, `reconcile` or `finish`; see below. |
| `kind` | no | `agent` (the default) or `application`: an application made from Agent on Azure 0.2.0; see [An application](#an-application). |
| `product-key` | no | Deprecated, read until the kit's 1.0.0. A job with `id-token: write` needs no key: leave it unset and remove it from the workflow. |

| Mode | When | What it does |
|---|---|---|
| `prepare` | Before `azure/login` | Reads the Azure ids for the environment from the release marker `agent/release.json` (a GitHub variable of the same name in the job's `env` overrides it), decides from the earlier attempts whether this attempt may write a version, and in Production verifies the reviewed pin, its successful Development run and the bundle. |
| `deploy` | After `azure/login`, when `release-mode` is `deploy` | Fetches the private check inputs, writes one immutable version, runs the kept checks, keeps the bundle and publishes the confirmation. |
| `reconcile` | After `azure/login`, when `release-mode` is `reconcile` | The same, but only reads and adopts: it never writes a version. |
| `finish` | Always | Keeps the content-free attempt phase and the check evidence. |

The variables a job's `env` may set over the marker's values are `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`,
`AZURE_SUBSCRIPTION_ID`, `IMPACT_REPLAY_CONTAINER_URL` and `IMPACT_ENDPOINT`, impact.ai's trace endpoint ending in
`/v1/traces`. Before 1.2.0 the endpoint was `IMPACT_OTLP_TRACES_ENDPOINT`, which is still read when `IMPACT_ENDPOINT` is
unset, until the kit's 1.0.0.

The action's outputs are set by `prepare` only; every other mode sets none.

| Output | Kind | Meaning |
|---|---|---|
| `client-id`, `tenant-id`, `subscription-id` | both | The Azure ids of the job's environment, for `azure/login`. |
| `release-mode` | both | `deploy` (a version may be written) or `reconcile` (read and adopt only). Always `deploy` for `application`, whose workflow deploys. |
| `version`, `release-id`, `image-tag`, `revision-suffix`, `resource-attributes` | `application` | The release's name; see [An application](#an-application). |
| `backend-image`, `frontend-image` | `application` | In Production, the images the verified pin names; empty in Development. |

An output of the other kind is empty. The Azure ids of an agent come from its release marker; a GitHub variable of the same
name in the job's `env` (`AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`) overrides the marker's value.

The step of mode `deploy` must be named exactly `Deploy and verify one immutable version` in Development and `Apply only
the reviewed Production release or rollback` in Production. GitHub's own record of an earlier attempt shows that step as
skipped only when it never started; with another name the job stays reconciliation-only, which is safe but never writes.

## An application

With `kind: application` the action runs two steps around your application's own release: your workflow builds both
images, runs `azd provision` and `azd deploy` in Development (or deploys the pinned images in Production) and runs your
own tests. The action names the release and confirms what was deployed; it never deploys.

```yaml
      - id: prepare
        uses: Impact-AI/impact-ai/release-action@<full commit sha> # release-action/vX.Y.Z
        with:
          kind: application
          environment: development
          mode: prepare
      - uses: azure/login@<commit> # vX.Y.Z
        with:
          client-id: ${{ steps.prepare.outputs.client-id }}
          tenant-id: ${{ steps.prepare.outputs.tenant-id }}
          subscription-id: ${{ steps.prepare.outputs.subscription-id }}
      # Your own steps: build, provision, deploy, test, then write out/application-receipt.json.
      - if: always()
        uses: Impact-AI/impact-ai/release-action@<full commit sha> # release-action/vX.Y.Z
        with:
          kind: application
          environment: development
          mode: finish
```

| Mode | What it does |
|---|---|
| `prepare` | Names the version: in Development this workflow's run number; in Production the version `releases/production.json` pins, after checking that its Development run succeeded on `development` and that the pinned images carry its tag. Opens the check run `impact.ai / release confirmed` on the run's commit as in progress. Passes the Azure ids through from the job's `env` (`AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, the GitHub variables `azd pipeline config` sets). |
| `finish` | Completes that check run from `out/application-receipt.json`: `success` with what was deployed, or `failure` when the receipt is missing or wrong, and then this step fails too. |

Outputs of `prepare`: `client-id`, `tenant-id`, `subscription-id`, `release-mode` (`deploy`), `version`, `release-id`
(`rel_` and the first 24 hex characters of the SHA-256 of `<owner>/<repository>|<commit>`), `image-tag`
(`v<version>-<first 7 characters of the commit>`), `revision-suffix` (`v<version>`), `resource-attributes` (the release
stamp in `OTEL_RESOURCE_ATTRIBUTES` form) and, in Production, `backend-image` and `frontend-image` from the verified pin.
It also sets `IMPACT_RELEASE_ID`, `IMPACT_RELEASE_VERSION` and `IMPACT_RELEASE_ENVIRONMENT` in the job's environment, for
`azd` to pass to both containers.

The receipt your workflow writes after it deployed, with each service's image and revision as `az containerapp show`
reports them (`properties.template.containers[0].image` and `properties.latestRevisionName`) and, in Development, what your
own tests counted:

```json
{
  "format": "impact-application-receipt/v1",
  "services": [
    { "name": "backend", "image": "<registry>/<image>:v7-1a2b3c4", "revision": "<app>--v7" },
    { "name": "frontend", "image": "<registry>/<image>:v7-1a2b3c4", "revision": "<app>--v7" }
  ],
  "tests": [{ "suite": "backend", "command": "bun test", "passed": 42, "total": 42 }]
}
```

Each image must carry the version's tag and each revision its suffix (`--v<version>`, optionally followed by `-<attempt>`).
In Production `tests` is left out: Production reruns none. The job needs `checks: write` for the check run and, in
Production, `actions: read` for the pin's Development run.

## Permissions

The job needs, and the action asks for nothing else:

```yaml
permissions:
  contents: read    # check out the repository
  actions: read     # read the earlier attempts of this run, and the Development run Production promotes
  checks: write     # report the check run on the merged commit
  id-token: write   # the job's GitHub OIDC token, for Azure and for impact.ai
```

It holds no Azure credential and no secret of impact.ai's: Azure sign-in is your `azure/login` step with your own
federated identity, and impact.ai admits the job by its GitHub OIDC token (`id-token: write`). The workflow's `GITHUB_TOKEN`
is used for GitHub's API only: to read earlier attempts and runs, to download and keep artifacts of the run, and to write the
one check run. The action keeps two artifacts for 90 days, `azure-<environment>-bundle` (the verified bundle that Production
promotes) and `azure-<environment>-attempt-<n>` (the content-free attempt phase and the check evidence). It writes no secret
to a log or an output.

## Pin it and keep it current

Pin the action by its full commit sha, with the tag as a comment, as in the example: `# release-action/vX.Y.Z`. A tag can
move; a commit cannot. The action's releases are tagged `release-action/vX.Y.Z`, and the tags of this repository's other
releases (`vX.Y.Z`, the kit) never share a commit with them.

Dependabot reads that form. With this in `.github/dependabot.yml` on your default branch it opens a pull request for each
new release of the action, and only for those: it takes the version from the tag after `release-action/`, considers only
tags with that prefix, and rewrites both the commit and the version in the comment.

```yaml
version: 2
updates:
  - package-ecosystem: github-actions
    directory: /
    target-branch: development
    schedule:
      interval: weekly
```

(Add the same entry for `production`; Dependabot reads the file from the default branch only, and the workflows live on
`development` and `production`.) What the pull request changes is only the pin:

```diff
-        uses: Impact-AI/impact-ai/release-action@<old commit sha> # release-action/v1.1.0
+        uses: Impact-AI/impact-ai/release-action@<new commit sha> # release-action/v1.2.0
```

Review it like any other change to your workflow, and read the version's summary in [versions.json](versions.json) or on its
release page. GitHub raises no Dependabot security alert for an action pinned by commit, so `versions.json` says which
versions carry a security fix (`"security": true` and what it fixes); impact.ai's setup reads it and marks such a version.
A published version is never replaced or deleted: a defect is fixed in the next version.

## Verify a release

Each release is built from one reviewed commit of `main` (the workflow refuses a tag that is not on it) and carries a signed
build provenance attestation. Its tag names the commit you pin, the release's file is exactly the `release-action/` folder at
that commit, and the attestation says which workflow of this repository built it. From a clone, or from your own machine:

```sh
# the commit the tag names is the commit your workflow pins
git ls-remote https://github.com/Impact-AI/impact-ai 'refs/tags/release-action/vX.Y.Z^{}'

# the release's file, and its signed provenance
gh release download release-action/vX.Y.Z --repo Impact-AI/impact-ai --pattern 'impact-ai-release-action-*.tar.gz'
gh attestation verify impact-ai-release-action-vX.Y.Z.tar.gz --repo Impact-AI/impact-ai \
  --signer-workflow Impact-AI/impact-ai/.github/workflows/release-action.yml
```

`gh attestation verify` fails unless the file is the one that workflow built and signed. To see what you run, unpack the file
and read `action.yml` and `scripts/`: they take no dependency, and they are the same files at your pinned commit.

## Develop it

The scripts run under Node's own type stripping with no dependencies (`node scripts/phase.ts`) on the Node.js version the action
installs (`node-version` in `action.yml`, 26 now; `mise.toml` pins the same one for the tests); the tests use `vitest`, the
only development dependency. `make test-release-action` from the root of this repository, or `npm ci --ignore-scripts && npm
test` here, runs them. [RELEASING.md](RELEASING.md) says how a version is released.

## Licence and security

Apache License 2.0, see [LICENSE](LICENSE): the repository's licence, which each release's file carries. Report a
vulnerability as described in [SECURITY.md](SECURITY.md).
