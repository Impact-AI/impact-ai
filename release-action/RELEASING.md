# Releasing the action

How a version of the release action is published. For the maintainers at Impact AI. The action is this folder
(`release-action/`) and nothing else: no other repository publishes into it, and the repository's tree on `main` is the
only source of what a customer's workflow runs.

The action has versions and tags of its own, separate from the kit's. A kit release is `vX.Y.Z`; an action release is
`release-action/vX.Y.Z`. A repository that uses the action, and Dependabot with it, sees only the second kind.

## Steps

1. **Change it.** In the development repository, a pull request changes `action.yml`, `scripts/` and `tests/` and passes
   `make test-release-action` (also part of `make ci`). A change that no customer can see needs no new version.
2. **Name the version.** For a version customers should take, in the same pull request: add its entry to `versions.json`
   (`version`, `date`, `security`, and a summary of at most 300 characters; `security: true` marks a fix, and the summary
   says what it fixes), set `latest` to it, and set the same number in `package.json`. `tests/release-files.test.ts`
   fails when `latest`, the newest entry and `package.json` disagree, or when `action.yml` names a script the folder does
   not carry. Add the change to the `[Unreleased]` section of the root [CHANGELOG.md](../CHANGELOG.md) too.
3. **Release the kit.** The folder reaches the public repository with the next kit release, as part of the tree
   (`scripts/publish-public.sh`, run by the workflow `publish`; [RELEASING.md](../RELEASING.md) of the repository). The
   internal-details check covers the folder like any other file. A kit release that leaves `versions.json` as it was
   carries the action unchanged and releases no new version of it.
4. **Tag it.** After the kit's release pull request is merged, the workflow `publish`, step `tag-action` with the version
   (or `scripts/publish-public.sh --tag-action X.Y.Z`), finds the first release commit of the public `main` whose
   `release-action/versions.json` says `latest` is `vX.Y.Z`, and tags `release-action/vX.Y.Z`, as the release identity, the
   first later commit of `main` that holds the folder as that release does: the merge commit of the release's pull request.
   The release commit itself carries the kit's tag `vX.Y.Z`, and no commit may carry both an action tag and a kit tag:
   Dependabot reads the version of a tag by dropping its path prefix and its `v`, and a commit with two tags of one number
   would be read as two versions of one thing. The script skips the release commits and every commit that has a kit tag,
   prints the push and pushes nothing. Pushing the tag starts the workflow `release-action` in the public repository.
5. **Publish.** The workflow `release-action` publishes nothing unless the tagged commit is on `main` and
   `release-action/versions.json` names the tag's version as its latest. It then builds the release's file, exactly the
   folder at that commit, attests its build provenance and creates the GitHub release with the version's summary.
6. **Check it.** From a clone, the way a customer does (see the [README](README.md), "Verify a release"):
   `gh attestation verify` on the release's file. Then pin the new commit, with its tag in the comment, in a test
   repository's workflow and let `prepare` run.

## Settings the release relies on

An owner applies these once, with the repository's other settings (`scripts/setup-public-repository.sh`):

* **Tags.** Two rulesets on the tags `release-action/v*`, `release action tags` (no update, no deletion) and `release action
  tag creation` (only the release App creates them), as `release tags` and `release tag creation` are for the kit's `v*`.
  `scripts/setup-public-repository.sh` makes all four.
* **Release workflow.** The workflow `release-action` has the permissions `contents: write`, `id-token: write` and
  `attestations: write` for its publishing job and `contents: read` for its check; nothing is granted to it as a whole.
* **Packages.** None: the action is published as a GitHub release and by its commit.

## A version that must not be used

A published version is never replaced or deleted. A defect is fixed in the next version, with `security: true` and the fix
in the summary when it is one; impact.ai's setup reads `versions.json` to mark a customer's pinned version as behind a
security fix, because GitHub raises no Dependabot security alert for an action pinned by commit.
