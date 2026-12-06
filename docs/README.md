# Documentation

The [chart README](../chart/impact-ai/README.md) is the place to start: requirements, install, values, verifying a
release, upgrade and uninstall. These pages hold the detail.

| Page | Covers |
|---|---|
| [Install options](install.md) | The install token step by step, giving the key yourself (GitOps), cloud identity, image mirrors, a new key |
| [How injection works](how-injection-works.md) | The annotation, automatic coverage, what is traced in Python and Node.js, agents, the setup report, log events |
| [Coexistence and stand-down](coexistence.md) | Beside another injector in the cluster, beside another tracer in the process |
| [What leaves the cluster](what-leaves-the-cluster.md) | Every field sent, the content default and how to turn content off |
| [Network capture](network-capture.md) | The opt-in component for languages without a library route: what it covers, the privileges it needs, what it sees and sends, the kernels it runs on, how to remove it |
| [Failure modes](failure-modes.md) | What happens to your workloads when a part of the kit or Impact AI is unavailable |
| [Security model](security-model.md) | RBAC of every component, network flows, admission rules, the install token's exposure |
| [AWS Lambda](aws-lambda.md) | The Python and Node.js layers: the change a function takes, how the layer runs, limits |
| [Amazon ECS and Fargate](aws-ecs.md) | The task definition change: init container, collector sidecar, the key held by the collector only |
| [Virtual machines](virtual-machines.md) | The host package: installer, collector service, launcher |
| [Azure](azure.md) | Where Application Insights' own route applies and where the kit's images do |
| [Troubleshooting](troubleshooting.md) | Symptoms, causes and fixes, and what to put in a bug report |
| [Compatibility](compatibility.md) | Runtimes, libraries and Kubernetes versions supported and tested, overhead, and the version policy |

Building, testing and releasing the kit: [CONTRIBUTING.md](../CONTRIBUTING.md).
