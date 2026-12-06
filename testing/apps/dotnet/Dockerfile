# syntax=docker/dockerfile:1
# SPDX-License-Identifier: Apache-2.0

# Fixture workloads for the .NET proofs (dotnet/tests/image): one image per .NET and C library (DOTNET=10.0|8.0,
# LIBC=glibc|musl; the .NET version is a parameter, and each version names its base images below; .NET 8 has glibc only),
# each with
#   /app/Chat.dll    an ASP.NET Core support assistant that calls a model through Microsoft.Extensions.AI and Microsoft
#                    Agent Framework, with no tracing of its own (chat/Program.cs)
#   /lite/Lite.dll   the same assistant with Microsoft.Extensions.AI's abstractions and the OpenAI provider's package
#                    only, without Microsoft.Extensions.AI (lite/Program.cs)
#   /sk/Sk.dll       the same on Semantic Kernel (sk/Program.cs), /openai/OpenAiApp.dll on the OpenAI .NET library
#                    (openai/Program.cs) and /azure/AzureApp.dll on Azure OpenAI (azure/Program.cs): the libraries that
#                    record their own spans
#   /own-hook/Own.StartupHook.dll   a startup hook of the workload's own, as an APM agent that attaches by one has
#   /opt/datadog     Datadog's .NET tracer 3.57.0 for this architecture, as its own install puts it: an APM vendor's
#                    profiler, which a workload turns on with CORECLR_PROFILER (both C libraries are in the archive)
# and, with --target older, a service on a .NET the kit is not proved on (.NET 8, glibc; older/Program.cs).
# Base images are pinned by digest, and every download by SHA-256. NuGet packages are restored from a folder of pinned
# packages only, with nothing from the network: `scripts/dotnet_deps.py feed` writes the lines below for every project and
# .NET here (the union), and `make lint` checks them.
ARG DOTNET=10.0
ARG LIBC=glibc
ARG TARGETARCH
FROM mcr.microsoft.com/dotnet/aspnet:10.0-noble@sha256:1a48394b6f29d3a32c79d9edecd4abda0ecbe8776d567dbfc4590ed6979c740c AS runtime-10.0-glibc
FROM mcr.microsoft.com/dotnet/aspnet:10.0-alpine@sha256:486297ae006e95ee2ee3112a2c03e3d26e41fbbc64b7a29e28e7a18cc36b12bb AS runtime-10.0-musl
FROM mcr.microsoft.com/dotnet/aspnet:8.0-noble@sha256:188854d2ed80c2768395bddde1af897ebe562509fbbbae8a3c1b504e42c65eae AS runtime-8.0-glibc

FROM --platform=$BUILDPLATFORM mcr.microsoft.com/dotnet/sdk:10.0-noble@sha256:212fe4cb74627d5adf9817a4088906ae3edff1bd853bb27565d4b46731efe61e AS build
ARG DOTNET
ENV DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1
ADD --checksum=sha256:792e0823371144390ac640c5af0f6e1c98bfc9f63158c466bb973b72898bff9d https://api.nuget.org/v3-flatcontainer/azure.ai.openai/2.1.0/azure.ai.openai.2.1.0.nupkg /feed/
ADD --checksum=sha256:8cc5200a0d2ce244cf0799bb9c6f4c7353f9a0e108178b66802006e59f9355ed https://api.nuget.org/v3-flatcontainer/azure.ai.openai/2.9.0-beta.1/azure.ai.openai.2.9.0-beta.1.nupkg /feed/
ADD --checksum=sha256:d2cbbfca567af3e14367a9a07e9deab26eeaa5f3ed0f9496ef91d76d586ce6a9 https://api.nuget.org/v3-flatcontainer/azure.core/1.44.1/azure.core.1.44.1.nupkg /feed/
ADD --checksum=sha256:68dc032897e4602fd015a3fcb42af01be845a7eb9b2ba914bc4bb82a1a603d37 https://api.nuget.org/v3-flatcontainer/azure.core/1.51.1/azure.core.1.51.1.nupkg /feed/
ADD --checksum=sha256:19bc9a44b781372bc9af1e3e4a481ec02964d67093b5d13bb0daa74a393c5413 https://api.nuget.org/v3-flatcontainer/google.protobuf/3.30.2/google.protobuf.3.30.2.nupkg /feed/
ADD --checksum=sha256:c6c0c1c7a207d71b9c8117e101d33aae72a3cf6d853ff01acd2a55611129c573 https://api.nuget.org/v3-flatcontainer/microsoft.agents.ai.abstractions/1.28.0/microsoft.agents.ai.abstractions.1.28.0.nupkg /feed/
ADD --checksum=sha256:491b1cb1bd8563f5c2a43414dcf0a1e30a293aac12342cc74a700f5b8645488e https://api.nuget.org/v3-flatcontainer/microsoft.agents.ai/1.28.0/microsoft.agents.ai.1.28.0.nupkg /feed/
ADD --checksum=sha256:782e0d0a4294100d8069195f8b8e3b52b1acb452b2f39cf1de3d7b34c4dd707c https://api.nuget.org/v3-flatcontainer/microsoft.aspnetcore.app.ref/8.0.33/microsoft.aspnetcore.app.ref.8.0.33.nupkg /feed/
ADD --checksum=sha256:de5ac27fb1cea5b919910c78fc94a92a2f1197e869f4d01a462f5da7ac6a31a4 https://api.nuget.org/v3-flatcontainer/microsoft.bcl.asyncinterfaces/10.0.2/microsoft.bcl.asyncinterfaces.10.0.2.nupkg /feed/
ADD --checksum=sha256:e3df87fe2170a7e01f0880af59caa8f6eb380b3c40a4f282dfb43912aaf0f895 https://api.nuget.org/v3-flatcontainer/microsoft.bcl.asyncinterfaces/6.0.0/microsoft.bcl.asyncinterfaces.6.0.0.nupkg /feed/
ADD --checksum=sha256:80fe99844b238db9b0e9ae3beec9bb52e3af185153c5961f444da42b12bc8e77 https://api.nuget.org/v3-flatcontainer/microsoft.bcl.hashcode/1.1.1/microsoft.bcl.hashcode.1.1.1.nupkg /feed/
ADD --checksum=sha256:cfca1c80e00519409dbb524345a5dd5102efaf6159398c30a5520caf6457f145 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.ai.abstractions/10.10.0/microsoft.extensions.ai.abstractions.10.10.0.nupkg /feed/
ADD --checksum=sha256:87e1367f89d8a4957ff281df09703c860a93786830930fb2ba1f5d0af3ad2245 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.ai.abstractions/10.11.0/microsoft.extensions.ai.abstractions.10.11.0.nupkg /feed/
ADD --checksum=sha256:2b7175b1ef28d3b4c15cbdf9200c698ecbe4a5bf382afd6912f0a1b9192c7453 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.ai.abstractions/10.5.0/microsoft.extensions.ai.abstractions.10.5.0.nupkg /feed/
ADD --checksum=sha256:9122b99756ad0133e75e1787f6a4f3e344ef8827d7327d3d00cc0c4c41e59dd0 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.ai.abstractions/10.5.2/microsoft.extensions.ai.abstractions.10.5.2.nupkg /feed/
ADD --checksum=sha256:f60e07a45b97d67eb0389d7d68dc62723287e0c9f8da03a8ea17e3de47e1950e https://api.nuget.org/v3-flatcontainer/microsoft.extensions.ai.evaluation/10.11.0/microsoft.extensions.ai.evaluation.10.11.0.nupkg /feed/
ADD --checksum=sha256:e56e5831edefe91451fdf58f98d2977fb7afd231f532f9903b906905fffc9122 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.ai.openai/10.11.0/microsoft.extensions.ai.openai.10.11.0.nupkg /feed/
ADD --checksum=sha256:5b877dde987380cf1dbd524cb68e66e3eccb2f85b204742f85762324a669af9b https://api.nuget.org/v3-flatcontainer/microsoft.extensions.ai.openai/10.5.0/microsoft.extensions.ai.openai.10.5.0.nupkg /feed/
ADD --checksum=sha256:8510cbc25ef42cdde1cec9317bb9e9fd6c8c2ce65fb3b9a2af6a73ab79aa3d28 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.ai/10.11.0/microsoft.extensions.ai.10.11.0.nupkg /feed/
ADD --checksum=sha256:39d5449def27f361c4940b77ddecd125b07d844ff99ff9419d12cbc225261481 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.ai/10.5.0/microsoft.extensions.ai.10.5.0.nupkg /feed/
ADD --checksum=sha256:bf66ebe438451a3495562c8fb853a939d9e875e65b040637b66ce16b2313e7b1 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.caching.abstractions/10.0.13/microsoft.extensions.caching.abstractions.10.0.13.nupkg /feed/
ADD --checksum=sha256:f720a7bfb4a66cd3aadb55b4ae69e9893e06924136a5c794df10351c4ef300ce https://api.nuget.org/v3-flatcontainer/microsoft.extensions.caching.abstractions/10.0.6/microsoft.extensions.caching.abstractions.10.0.6.nupkg /feed/
ADD --checksum=sha256:e50192eccaab5c2ba6df50ebeba31252b6afcca62c274f74546a4f631224fab8 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.compliance.abstractions/10.10.0/microsoft.extensions.compliance.abstractions.10.10.0.nupkg /feed/
ADD --checksum=sha256:632deba4e226d5510f7584f219e1bb4bc6cd4fe001692262620b155957991ad5 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.configuration.abstractions/10.0.10/microsoft.extensions.configuration.abstractions.10.0.10.nupkg /feed/
ADD --checksum=sha256:39f70f783bfb449befbfb9ecfb008c01009d1bf1ded8ab7157a311970be9df92 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.configuration.abstractions/10.0.3/microsoft.extensions.configuration.abstractions.10.0.3.nupkg /feed/
ADD --checksum=sha256:dabf90bddd2edf33837d0d4d00bfaabbe5b95c66aa2639b7d5b1ba48624a667d https://api.nuget.org/v3-flatcontainer/microsoft.extensions.dependencyinjection.abstractions/10.0.10/microsoft.extensions.dependencyinjection.abstractions.10.0.10.nupkg /feed/
ADD --checksum=sha256:676f9bb47a23af349f85b6f45f71d7a634db60a71b5c9f370d037215a8f3ac8c https://api.nuget.org/v3-flatcontainer/microsoft.extensions.dependencyinjection.abstractions/10.0.13/microsoft.extensions.dependencyinjection.abstractions.10.0.13.nupkg /feed/
ADD --checksum=sha256:505f53d77579490c49cb69ac7cb9b2a2f2e68ad66b8c96b27fc8071feb8ad9e8 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.dependencyinjection.abstractions/10.0.2/microsoft.extensions.dependencyinjection.abstractions.10.0.2.nupkg /feed/
ADD --checksum=sha256:4a107de2312db2ae57e6beb10d943ec28b59606dce3ca3821cd1b2e01ecd545b https://api.nuget.org/v3-flatcontainer/microsoft.extensions.dependencyinjection.abstractions/10.0.3/microsoft.extensions.dependencyinjection.abstractions.10.0.3.nupkg /feed/
ADD --checksum=sha256:9458996fcd647c124aec9d1bd00d94229c9d3d14fbdd772ce7b1b37fffb5c577 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.dependencyinjection.abstractions/10.0.6/microsoft.extensions.dependencyinjection.abstractions.10.0.6.nupkg /feed/
ADD --checksum=sha256:51f2df1100245f10da54f0bb7e813f277155117777d4fbbab902214e27372606 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.dependencyinjection.abstractions/8.0.2/microsoft.extensions.dependencyinjection.abstractions.8.0.2.nupkg /feed/
ADD --checksum=sha256:ffd516411008d9ea2872725659fd64b67031ff51adeb9735e9f7345eaafdf824 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.dependencyinjection/10.0.2/microsoft.extensions.dependencyinjection.10.0.2.nupkg /feed/
ADD --checksum=sha256:be157a2858410586e06a919a9f24a21e1c9c9c7495a8fa88ca783c3b1017890f https://api.nuget.org/v3-flatcontainer/microsoft.extensions.diagnostics.abstractions/10.0.10/microsoft.extensions.diagnostics.abstractions.10.0.10.nupkg /feed/
ADD --checksum=sha256:26094ab42ebe8df8a0811514e405c2ea6474716d6ddccdf7c11ed65cac898c1b https://api.nuget.org/v3-flatcontainer/microsoft.extensions.diagnostics.abstractions/10.0.3/microsoft.extensions.diagnostics.abstractions.10.0.3.nupkg /feed/
ADD --checksum=sha256:bb79d3099a6aaa7e872159b43b6e199a6cb23656e65239aaf000de28cbb82725 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.fileproviders.abstractions/10.0.10/microsoft.extensions.fileproviders.abstractions.10.0.10.nupkg /feed/
ADD --checksum=sha256:b9601987f45d3048b04ccdb7d752a50ca2b62c1a3cd6d2185cf4d4cc95db71e0 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.fileproviders.abstractions/10.0.3/microsoft.extensions.fileproviders.abstractions.10.0.3.nupkg /feed/
ADD --checksum=sha256:8630d8878798bea4530828dafa3a4ec868b528004c95eaf37102b2ab95956d4a https://api.nuget.org/v3-flatcontainer/microsoft.extensions.filesystemglobbing/10.0.12/microsoft.extensions.filesystemglobbing.10.0.12.nupkg /feed/
ADD --checksum=sha256:59589a29dd1c6c7697cc561de82ba85effced1179b9f9616c406e66fa1581820 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.hosting.abstractions/10.0.10/microsoft.extensions.hosting.abstractions.10.0.10.nupkg /feed/
ADD --checksum=sha256:77ccd7c937e055da24f82820e440b4e031f888f42d2f1954f42b06cb9f9dafab https://api.nuget.org/v3-flatcontainer/microsoft.extensions.hosting.abstractions/10.0.3/microsoft.extensions.hosting.abstractions.10.0.3.nupkg /feed/
ADD --checksum=sha256:99ca914981b742d06508051bc7b326692bc6e8a2ad005c7e1356787405a84d66 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.logging.abstractions/10.0.10/microsoft.extensions.logging.abstractions.10.0.10.nupkg /feed/
ADD --checksum=sha256:8c09f4328a801716b8997707fb567013db193935b4ef9e69897c83dc9c56c8b1 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.logging.abstractions/10.0.13/microsoft.extensions.logging.abstractions.10.0.13.nupkg /feed/
ADD --checksum=sha256:9484ad4883d3c5aa024685011ec04f5d96ee563e62a34db7f745a4c9ea727e5c https://api.nuget.org/v3-flatcontainer/microsoft.extensions.logging.abstractions/10.0.3/microsoft.extensions.logging.abstractions.10.0.3.nupkg /feed/
ADD --checksum=sha256:e228e95ede0fa1335c985e5d97fac46644560408ee901db6f655ed06d261c67e https://api.nuget.org/v3-flatcontainer/microsoft.extensions.logging.abstractions/10.0.6/microsoft.extensions.logging.abstractions.10.0.6.nupkg /feed/
ADD --checksum=sha256:d461102239a1953e756a281c8def3be0aa06df17c347387bd85a1068e2c4d7b4 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.objectpool/8.0.31/microsoft.extensions.objectpool.8.0.31.nupkg /feed/
ADD --checksum=sha256:4b890f1ecc865a90ad99d8fe4bf2149d93aa600037461859c3be965aae90b308 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.options/10.0.10/microsoft.extensions.options.10.0.10.nupkg /feed/
ADD --checksum=sha256:28361a54149d344ba1b37535eb8455d27db4723c2ba62eee23bd41d23fd416c0 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.options/10.0.3/microsoft.extensions.options.10.0.3.nupkg /feed/
ADD --checksum=sha256:a8e29bc5a9879776fe7dba4b42cdc08e781ae1ccf57b9d12cd0402ad7ca8f1c7 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.primitives/10.0.10/microsoft.extensions.primitives.10.0.10.nupkg /feed/
ADD --checksum=sha256:7a5f1dcbcc6e7b94cb3e7c18d22acef5823949fe94b4076ad20ff057322c6e6f https://api.nuget.org/v3-flatcontainer/microsoft.extensions.primitives/10.0.13/microsoft.extensions.primitives.10.0.13.nupkg /feed/
ADD --checksum=sha256:c341be216f64cfbd2e835044b894de4b537bc1ead0866b3781097a383ccd2294 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.primitives/10.0.3/microsoft.extensions.primitives.10.0.3.nupkg /feed/
ADD --checksum=sha256:fe24850ebc90225f2b97e4edaf3ba74f92dc6cfb1009e0b657ef429d2d4fe027 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.primitives/10.0.6/microsoft.extensions.primitives.10.0.6.nupkg /feed/
ADD --checksum=sha256:2d9aa1553a7dac59e9d5ff55b3be07068cdb1d3e0e05236c0e6b1f98f572072a https://api.nuget.org/v3-flatcontainer/microsoft.extensions.vectordata.abstractions/10.10.0/microsoft.extensions.vectordata.abstractions.10.10.0.nupkg /feed/
ADD --checksum=sha256:2097091ebd07ff1db2a31dab143a3048b15a8e81b16cc8c25a0e45431e6a41c4 https://api.nuget.org/v3-flatcontainer/microsoft.extensions.vectordata.abstractions/10.5.2/microsoft.extensions.vectordata.abstractions.10.5.2.nupkg /feed/
ADD --checksum=sha256:56f1ef70552fac61c4b67f728e32c2709d969a73e90d7320e5928291392845a2 https://api.nuget.org/v3-flatcontainer/microsoft.ml.tokenizers/2.0.0/microsoft.ml.tokenizers.2.0.0.nupkg /feed/
ADD --checksum=sha256:154d7e2ad85d731061a153f6dc0b14a1f3d05de0790547571f6abf3c556e642e https://api.nuget.org/v3-flatcontainer/microsoft.netcore.app.ref/8.0.33/microsoft.netcore.app.ref.8.0.33.nupkg /feed/
ADD --checksum=sha256:59160f890a2cd106d488269ea4ab7447f9514a9fa996ab3c85fcd0e76de9d6a1 https://api.nuget.org/v3-flatcontainer/microsoft.semantickernel.abstractions/1.82.0/microsoft.semantickernel.abstractions.1.82.0.nupkg /feed/
ADD --checksum=sha256:97295147650a706a2707ebfb35c77efdef29a08d51cfef662de8b4788dbc13f4 https://api.nuget.org/v3-flatcontainer/microsoft.semantickernel.connectors.azureopenai/1.82.0/microsoft.semantickernel.connectors.azureopenai.1.82.0.nupkg /feed/
ADD --checksum=sha256:d6067720631e28705749353fb4bacc40468a8183824a63d3ec1ed0e3f41044e8 https://api.nuget.org/v3-flatcontainer/microsoft.semantickernel.connectors.openai/1.82.0/microsoft.semantickernel.connectors.openai.1.82.0.nupkg /feed/
ADD --checksum=sha256:bcc4d15a3c48a0aa5d86b64a1d27274e493ebac3ad9ffe79d0e7f82c934a7a9b https://api.nuget.org/v3-flatcontainer/microsoft.semantickernel.core/1.82.0/microsoft.semantickernel.core.1.82.0.nupkg /feed/
ADD --checksum=sha256:ee08fb6ef0ed83c2724f42cf0d209d34f58648728facf81b3b6398253fde558f https://api.nuget.org/v3-flatcontainer/microsoft.semantickernel/1.82.0/microsoft.semantickernel.1.82.0.nupkg /feed/
ADD --checksum=sha256:c795812a387d300907188a040d9dcbed888ea21ef5ab4b605456853144ebf400 https://api.nuget.org/v3-flatcontainer/openai/2.1.0/openai.2.1.0.nupkg /feed/
ADD --checksum=sha256:c0282bd7535f6770dd0eaf3bd0210bf6087e91b555ca2e6a88c876efb2b4efac https://api.nuget.org/v3-flatcontainer/openai/2.10.0/openai.2.10.0.nupkg /feed/
ADD --checksum=sha256:49c84ea677ef68b2bd9bdeb236c56f80e7bece489b86c4caafd496829f09ab8a https://api.nuget.org/v3-flatcontainer/openai/2.15.0/openai.2.15.0.nupkg /feed/
ADD --checksum=sha256:81804d68e7b8f52d15c99c6ff026f5b4e71102f6449fb4b060c02fabb4eb674c https://api.nuget.org/v3-flatcontainer/openai/2.9.1/openai.2.9.1.nupkg /feed/
ADD --checksum=sha256:162b9e5896b06466abfbe3b3b43156c54da7404e558a1f6262c737b84c74b613 https://api.nuget.org/v3-flatcontainer/system.clientmodel/1.1.0/system.clientmodel.1.1.0.nupkg /feed/
ADD --checksum=sha256:4d5adfc7f21a8268991dddc722b93094817ff6b6db20e3547aa3a96a623af15b https://api.nuget.org/v3-flatcontainer/system.clientmodel/1.10.0/system.clientmodel.1.10.0.nupkg /feed/
ADD --checksum=sha256:431e52106cbad62f4d18897f7ea093fdd1969bdac6946581a4167f7e42587744 https://api.nuget.org/v3-flatcontainer/system.clientmodel/1.16.0/system.clientmodel.1.16.0.nupkg /feed/
ADD --checksum=sha256:30d14dac20210febe3f7b8155dd2489b742663efb2db9cc166d8885eb19d4367 https://api.nuget.org/v3-flatcontainer/system.clientmodel/1.2.1/system.clientmodel.1.2.1.nupkg /feed/
ADD --checksum=sha256:f3f7de8a6f843af663d0c53e821173db9ed0ccd50dfa295af69ede080382a6e8 https://api.nuget.org/v3-flatcontainer/system.clientmodel/1.9.0/system.clientmodel.1.9.0.nupkg /feed/
ADD --checksum=sha256:ff33bb2a1afed4cdb4380a1deecef615eaf3ee6418266d03c42ba3f31ab51733 https://api.nuget.org/v3-flatcontainer/system.diagnostics.diagnosticsource/10.0.10/system.diagnostics.diagnosticsource.10.0.10.nupkg /feed/
ADD --checksum=sha256:ac122d8764d5e807750f699020c8c89395b8275577b9453eeece8616bbd33952 https://api.nuget.org/v3-flatcontainer/system.diagnostics.diagnosticsource/10.0.13/system.diagnostics.diagnosticsource.10.0.13.nupkg /feed/
ADD --checksum=sha256:690fd513399d55bf2c1644ef112b4a24b51a55104e4d40f8934b0d46a24df7c4 https://api.nuget.org/v3-flatcontainer/system.diagnostics.diagnosticsource/10.0.14/system.diagnostics.diagnosticsource.10.0.14.nupkg /feed/
ADD --checksum=sha256:610ceee7413bff5b25c3c21c16456941ddf7fc8c96c358496a94c8b1c9e81794 https://api.nuget.org/v3-flatcontainer/system.diagnostics.diagnosticsource/10.0.3/system.diagnostics.diagnosticsource.10.0.3.nupkg /feed/
ADD --checksum=sha256:40abd943d5e41813a5720e3206988ec30739567425fd1530a2136f23216de055 https://api.nuget.org/v3-flatcontainer/system.diagnostics.diagnosticsource/10.0.6/system.diagnostics.diagnosticsource.10.0.6.nupkg /feed/
ADD --checksum=sha256:5e2f30ad48d5962a33fff4cf423147a9c57f406853aa74df51c96db0d95c089e https://api.nuget.org/v3-flatcontainer/system.diagnostics.diagnosticsource/6.0.1/system.diagnostics.diagnosticsource.6.0.1.nupkg /feed/
ADD --checksum=sha256:e73811c845c36b7b5da0b25f4fdb573300c691fd9f45d5698f8403de136cf88e https://api.nuget.org/v3-flatcontainer/system.io.pipelines/10.0.10/system.io.pipelines.10.0.10.nupkg /feed/
ADD --checksum=sha256:5cab29bacbeee21ff054dcca2f40a20530752671aa96dd8514bb695773317220 https://api.nuget.org/v3-flatcontainer/system.io.pipelines/10.0.13/system.io.pipelines.10.0.13.nupkg /feed/
ADD --checksum=sha256:5b6b1f3a307ee2f3ab110d6700f641420f30f3e12b368bee17b15a79ab0fbe71 https://api.nuget.org/v3-flatcontainer/system.io.pipelines/10.0.6/system.io.pipelines.10.0.6.nupkg /feed/
ADD --checksum=sha256:66e85f0fd1e9d872e4eb4e445613ca22982eb67bf56506fe9c8fb8a2a2de1580 https://api.nuget.org/v3-flatcontainer/system.linq.asyncenumerable/10.0.4/system.linq.asyncenumerable.10.0.4.nupkg /feed/
ADD --checksum=sha256:0b801a0a2b92d412e58d9abedd55132721d103a2053c83b481664ac3685bb79a https://api.nuget.org/v3-flatcontainer/system.memory.data/10.0.1/system.memory.data.10.0.1.nupkg /feed/
ADD --checksum=sha256:289a3b8d38e196a359acda1ea94b3c0aa1210f4fba14b06f7655a5fb4d12e79a https://api.nuget.org/v3-flatcontainer/system.memory.data/10.0.10/system.memory.data.10.0.10.nupkg /feed/
ADD --checksum=sha256:1de7cac82b8d27b6ce34e56a1a2d9649c1ba5c8a05c9f192c1340cf4e974ebe5 https://api.nuget.org/v3-flatcontainer/system.memory.data/10.0.3/system.memory.data.10.0.3.nupkg /feed/
ADD --checksum=sha256:f37fdbc67defcafd7b7500c3a87d4bdf20e996e84ec484b95d1dbb7f83a7084a https://api.nuget.org/v3-flatcontainer/system.memory.data/6.0.0/system.memory.data.6.0.0.nupkg /feed/
ADD --checksum=sha256:e5f3b7f04fb9724ebc0cfa9838566b68adcf3d6c63314e170bb53644d5675658 https://api.nuget.org/v3-flatcontainer/system.net.serversentevents/10.0.10/system.net.serversentevents.10.0.10.nupkg /feed/
ADD --checksum=sha256:b382fbd2332dd6bc8623a27bd5280cb94b8be1c7fde1a5f72231c4e3120645b4 https://api.nuget.org/v3-flatcontainer/system.net.serversentevents/10.0.14/system.net.serversentevents.10.0.14.nupkg /feed/
ADD --checksum=sha256:14a21303d453f4c9519b2de47cefa1039e32265ad657f5cd6e1bdbc80094bd82 https://api.nuget.org/v3-flatcontainer/system.net.serversentevents/10.0.2/system.net.serversentevents.10.0.2.nupkg /feed/
ADD --checksum=sha256:e4621f889f2620d363edd4b0ef5ce22ff728fe25684dc652ac7c5412dae68efa https://api.nuget.org/v3-flatcontainer/system.numerics.tensors/10.0.10/system.numerics.tensors.10.0.10.nupkg /feed/
ADD --checksum=sha256:0e141778b912727a940871a169e2f6e568fa514e3b87038ca4a75462d3332573 https://api.nuget.org/v3-flatcontainer/system.numerics.tensors/10.0.13/system.numerics.tensors.10.0.13.nupkg /feed/
ADD --checksum=sha256:27e9d4dad7bd0aff539c1bc389a33e50894e3f611bedff5df703daac61f5d387 https://api.nuget.org/v3-flatcontainer/system.numerics.tensors/10.0.6/system.numerics.tensors.10.0.6.nupkg /feed/
ADD --checksum=sha256:a9d49320581fda1b4f4be6212c68c01a22cdf228026099c20a8eabefcf90f9cf https://api.nuget.org/v3-flatcontainer/system.numerics.vectors/4.5.0/system.numerics.vectors.4.5.0.nupkg /feed/
ADD --checksum=sha256:6c41b53e70e9eee298cff3a02ce5acdd15b04125589be0273f0566026720a762 https://api.nuget.org/v3-flatcontainer/system.runtime.compilerservices.unsafe/6.0.0/system.runtime.compilerservices.unsafe.6.0.0.nupkg /feed/
ADD --checksum=sha256:f695ce8cd0c57074dbc861cbe91ae8fec6989bb8f14a03a395427e68b0507a03 https://api.nuget.org/v3-flatcontainer/system.text.encodings.web/10.0.10/system.text.encodings.web.10.0.10.nupkg /feed/
ADD --checksum=sha256:6ea32156a8c5bd877a6cf109cc5c3482f98df4a0715d4f8dcdb3a50ba1a9a137 https://api.nuget.org/v3-flatcontainer/system.text.encodings.web/10.0.13/system.text.encodings.web.10.0.13.nupkg /feed/
ADD --checksum=sha256:b909e68333c2c486fd3c314ef53867b9a2baf1b365ae421ab9e082c40fa8d3e6 https://api.nuget.org/v3-flatcontainer/system.text.encodings.web/10.0.6/system.text.encodings.web.10.0.6.nupkg /feed/
ADD --checksum=sha256:51e9831c61684081bb39b430465ba155fe8082d42291f1c4a0f2c2ea06c5c91a https://api.nuget.org/v3-flatcontainer/system.text.encodings.web/6.0.0/system.text.encodings.web.6.0.0.nupkg /feed/
ADD --checksum=sha256:59f4a03a944be0329f22bcbf1fe787c491c7ae3e84359dfe3fa436a25dd1d973 https://api.nuget.org/v3-flatcontainer/system.text.json/10.0.1/system.text.json.10.0.1.nupkg /feed/
ADD --checksum=sha256:be50bbe83a74f8d6360c2e8ee6f166e9bf65a0625f83fb6084e25f292ea2efbf https://api.nuget.org/v3-flatcontainer/system.text.json/10.0.10/system.text.json.10.0.10.nupkg /feed/
ADD --checksum=sha256:c36743c19c6e9d3e1f9ea8b38f724487b9fb8a959be53c621c9cc8ae93ba0b93 https://api.nuget.org/v3-flatcontainer/system.text.json/10.0.13/system.text.json.10.0.13.nupkg /feed/
ADD --checksum=sha256:13580f1cc02e936b51e1cc927027ec4a50c37ab8652c040251964c881c88935f https://api.nuget.org/v3-flatcontainer/system.text.json/10.0.3/system.text.json.10.0.3.nupkg /feed/
ADD --checksum=sha256:257341962d224044919d353c0b95a07296e832117f2fa8446899fd9263b647c3 https://api.nuget.org/v3-flatcontainer/system.text.json/10.0.6/system.text.json.10.0.6.nupkg /feed/
ADD --checksum=sha256:f4013fe5db380ea11f6f497edbb7c205349e6027515a1c61d81860f082af22ea https://api.nuget.org/v3-flatcontainer/system.text.json/6.0.0/system.text.json.6.0.0.nupkg /feed/
ADD --checksum=sha256:5228d88747711631629cc3d24c9a1bf7aa1a464366f96b1afbb15f83a9919ec7 https://api.nuget.org/v3-flatcontainer/system.text.json/6.0.10/system.text.json.6.0.10.nupkg /feed/
ADD --checksum=sha256:c635c1d78ccb8bb043ed04374e43da55afabbbaeaa894cca9b3dc903e043a441 https://api.nuget.org/v3-flatcontainer/system.threading.channels/10.0.13/system.threading.channels.10.0.13.nupkg /feed/
ADD --checksum=sha256:a0eaf11e9dc26da2f873ddf7f8606740d28ebbddfa6266ec1c29332b77263f31 https://api.nuget.org/v3-flatcontainer/system.threading.channels/10.0.6/system.threading.channels.10.0.6.nupkg /feed/
ADD --checksum=sha256:a304a963cc0796c5179f9c6b7d8022bbce3b2fa7c029eb6196f631f7b462d678 https://api.nuget.org/v3-flatcontainer/system.threading.tasks.extensions/4.5.4/system.threading.tasks.extensions.4.5.4.nupkg /feed/
WORKDIR /src
COPY chat/ ./chat/
COPY lite/ ./lite/
COPY sk/ ./sk/
COPY openai/ ./openai/
COPY azure/ ./azure/
COPY own-hook/ ./own-hook/
RUN dotnet publish chat/Chat.csproj -c Release -o /out -p:DotnetVersion=${DOTNET} --source /feed \
 && dotnet publish lite/Lite.csproj -c Release -o /out-lite -p:DotnetVersion=${DOTNET} --source /feed \
 && dotnet publish sk/Sk.csproj -c Release -o /out-sk -p:DotnetVersion=${DOTNET} --source /feed \
 && dotnet publish openai/OpenAiApp.csproj -c Release -o /out-openai -p:DotnetVersion=${DOTNET} --source /feed \
 && dotnet publish azure/AzureApp.csproj -c Release -o /out-azure -p:DotnetVersion=${DOTNET} --source /feed \
 && dotnet build own-hook/Own.StartupHook.csproj -c Release -o /out-own-hook -p:DotnetVersion=${DOTNET} --source /feed

FROM --platform=$BUILDPLATFORM docker.io/library/busybox:1.37@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec AS datadog-amd64
ADD --checksum=sha256:f1f87e948fc36e16f13bd32affcedd1ca914634433ab19a5d1c40987cc12d40c https://github.com/DataDog/dd-trace-dotnet/releases/download/v3.57.0/datadog-dotnet-apm-3.57.0.tar.gz /download/datadog.tar.gz

FROM --platform=$BUILDPLATFORM docker.io/library/busybox:1.37@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec AS datadog-arm64
ADD --checksum=sha256:9889a09095bf08194094ebdcfb673bb0206089158d323cd5f55e002c54dc4e4f https://github.com/DataDog/dd-trace-dotnet/releases/download/v3.57.0/datadog-dotnet-apm-3.57.0.arm64.tar.gz /download/datadog.tar.gz

FROM datadog-${TARGETARCH} AS datadog
RUN mkdir -p /opt/datadog && tar -xzf /download/datadog.tar.gz -C /opt/datadog && chmod -R go+rX /opt/datadog

# The service on .NET 8 (--target older): built by .NET 8's SDK, which has everything it needs, so nothing is restored.
FROM --platform=$BUILDPLATFORM mcr.microsoft.com/dotnet/sdk:8.0-noble@sha256:50ccf8db55d70df7338dd91c303764ab9c7ffc7253d8f32cf6961950966975c8 AS build-older
ENV DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1
WORKDIR /src
COPY older/ ./
RUN mkdir /feed && dotnet publish Older.csproj -c Release -o /out -p:DotnetVersion=8.0 --source /feed

FROM mcr.microsoft.com/dotnet/aspnet:8.0-noble@sha256:188854d2ed80c2768395bddde1af897ebe562509fbbbae8a3c1b504e42c65eae AS older
COPY --from=build-older /out /app
WORKDIR /app
EXPOSE 8000
CMD ["dotnet", "/app/Older.dll"]

FROM runtime-${DOTNET}-${LIBC}
COPY --from=build /out /app
COPY --from=build /out-lite /lite
COPY --from=build /out-sk /sk
COPY --from=build /out-openai /openai
COPY --from=build /out-azure /azure
COPY --from=build /out-own-hook/Own.StartupHook.dll /own-hook/Own.StartupHook.dll
COPY --from=datadog /opt/datadog /opt/datadog
WORKDIR /app
EXPOSE 8000
CMD ["dotnet", "/app/Chat.dll"]
