# Azure

Two routes exist for the workloads that run on Azure's compute, and they do different things.

- **The native route: Application Insights with OpenTelemetry.** Azure Monitor's OpenTelemetry support sends an
  application's traces to Application Insights. It is the route for the application's own performance telemetry in the
  customer's Azure Monitor, and Azure's own agents and extensions (the managed agent of Container Apps, the Functions
  host's Application Insights integration, App Service's auto-instrumentation) route data; the application carries the SDK.
  It does not send the AI library spans of this kit (model, tokens, content, qualified per library version) to Impact AI.
- **The kit's route: its images.** The init container and collector sidecar pattern of [ECS](aws-ecs.md) applies where the
  platform runs more than one container in a unit and shares a volume between them. Every route sends OTLP to a
  configurable endpoint, so a workload in an Azure region sends to the ingest of the environment that is in Europe.

The two do not exclude each other: a workload can keep Application Insights and add the kit. The package stands down
beside another tracer in the same process, so where an application already runs Azure Monitor's OpenTelemetry
distribution in-process, the kit's package starts only where the coexistence list says that is safe
([coexistence](coexistence.md)); otherwise the spans reach Impact AI through the collector that Application Insights'
distribution can fan out to.

| Target | Native route | The kit |
|---|---|---|
| Azure Container Apps | The environment's managed OpenTelemetry agent routes the app's data to Application Insights or an OTLP endpoint; the app carries the SDK. | Init container, an empty volume and a collector sidecar: [`azure/containerapp.yaml`](azure/containerapp.yaml). Container Apps supports init containers, sidecars and an empty-volume mount, which is all the pattern needs. |
| App Service on Linux with a custom container | The Application Insights agent where the platform supports the runtime. | Copy the package into the image at build time (below); a collector is the same image as a second container where the plan supports sidecars, or an OTLP endpoint that the customer runs. |
| App Service (code) and Azure Functions | The platform's own Application Insights integration. | Not covered: there is no place to put the package that the customer does not own. A Functions app in a custom container takes the build-time copy below. |

Build-time copy, for a platform with one container (a Dockerfile of the application):

```dockerfile
COPY --from=ghcr.io/impact-ai/autoinstrumentation-python:<kit release> /autoinstrumentation /impact-ai
ENV PYTHONPATH=/impact-ai/opentelemetry/instrumentation/auto_instrumentation:/impact-ai \
    IMPACT_OTLP_ENDPOINT=https://<an OTLP endpoint reachable from the app, a collector that holds the key>
```

(`NODE_OPTIONS=--require /impact-ai/autoinstrumentation.js` for Node.js.) The ingest key never goes into the image or the
application settings: the endpoint is a collector that holds it.

## Verified here, and not

`chart/tests/test_azure_docs.py` checks that the Container Apps example is valid YAML in the shape of the Container Apps
API (init container, empty volume, a secret that is a Key Vault reference, the key only in the collector's environment)
and that its images, start settings and collector configuration are the ones the ECS manifest and the images use. Nothing
ran on Azure: the field names are those of the Container Apps API as documented when this was written (26 November
2026), and the platform's behaviour is first proven by the person who deploys the example in a subscription.
