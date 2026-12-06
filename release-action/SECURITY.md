# Security policy

## Report a vulnerability

Please report a vulnerability privately, not as a public issue:

* In GitHub: [Report a vulnerability](https://github.com/Impact-AI/impact-ai/security/advisories/new),
  under the Security tab of this repository.
* By e-mail: security@impact.ai

Say which version you looked at (the commit pinned in your workflow, and its version comment), what you did and what
you saw. We reply within 3 business days, tell you what we found, and agree the disclosure date with you before anything
is published. If you wish, the advisory credits you.

## What this covers

What this folder publishes: the composite action in `action.yml` and the scripts it runs in `scripts/`, and the version
manifest `versions.json`. The rest of the repository has its own [security policy](../SECURITY.md); report to the same address.

## Supported versions

Security fixes go into a new release, marked `"security": true` in `versions.json` with what it fixes. To get one, let
Dependabot update the commit your workflow pins, or pin the new version's commit yourself.

| Version | Security fixes |
|---|---|
| The latest release | yes |
| Earlier releases | upgrade to the latest |

A release `release-action/vX.Y.Z` is made only from a commit of the protected `main` branch, and carries a build provenance
attestation that `gh attestation verify` checks (see the README).
