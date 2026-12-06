# syntax=docker/dockerfile:1
# SPDX-License-Identifier: Apache-2.0

# Fixture workloads for the Java image's AI cells (java/tests/image/test_java_genai.py): one image per Java and per series
# of the OpenAI Java SDK (JAVA=17|21|25, OPENAI=4|1), each with
#   /app/app.jar   a plain JDK HTTP server that calls a model through the OpenAI Java SDK and through the AWS SDK for Java
#                  2.x (Amazon Bedrock Runtime, Converse), with no tracing of its own (src/fixture/GenAiApp.java)
#   /deps/*.jar    those SDKs and everything they load, the class path of the app
# No build tool and no dependency resolution: every jar is fetched from Maven Central by URL and SHA-256 (ADD --checksum),
# the lines written by scripts/java_genai_deps.py from the pom of each series, and `make lint` checks them. The app is
# compiled for Java 17 against the jars of its series, so that one source serves every cell. Base images are pinned by
# digest. The fixtures call the mock at $STUB_URL, never a real provider.
ARG JAVA=21
ARG OPENAI=4
FROM docker.io/library/eclipse-temurin:17-jre-noble@sha256:8ee89ca3f9eb6a931a2b2e8b2901a4af3554383f8077558e3631d49bb58cff1d AS java17
FROM docker.io/library/eclipse-temurin:21-jre-noble@sha256:0eda5830ed7b669abc246a8dc520ea8a23cab06f9a8d4b6964109e2f2394e46f AS java21
FROM docker.io/library/eclipse-temurin:25-jre-noble@sha256:a98128a57de944a72bd31fbc79b898edd5a5864d3652071d5bbd2160ab7d7dce AS java25

# The jars of the newest series of the OpenAI Java SDK (pom-openai-4.xml: 4.114.0, with AWS SDK 2.59.10).
FROM scratch AS deps-4
ADD --checksum=sha256:cb868f231c5cceb89d795ea00e6e1b7a93b8f4ac1ce1d8be76dde322dff4a046 https://repo1.maven.org/maven2/com/fasterxml/classmate/1.7.0/classmate-1.7.0.jar /deps/classmate-1.7.0.jar
ADD --checksum=sha256:798c85b86e7420d0b4eb91e7b3e37d4bee673c61de37a616ba51a7539631e6b7 https://repo1.maven.org/maven2/com/fasterxml/jackson/core/jackson-annotations/2.18.9/jackson-annotations-2.18.9.jar /deps/jackson-annotations-2.18.9.jar
ADD --checksum=sha256:e03144f48c8d5307da2894570b4972aab8c72f22440f8dcdb745be2485ce2024 https://repo1.maven.org/maven2/com/fasterxml/jackson/core/jackson-core/2.18.9/jackson-core-2.18.9.jar /deps/jackson-core-2.18.9.jar
ADD --checksum=sha256:71595a3f7ff58344ec0496a9f9ec9f623ef7b85b45402d88f1ca261f1bc4b42c https://repo1.maven.org/maven2/com/fasterxml/jackson/core/jackson-databind/2.18.9/jackson-databind-2.18.9.jar /deps/jackson-databind-2.18.9.jar
ADD --checksum=sha256:c0f2490297fd3d376e28eb3bdb58e8c99e4a079493f5dabd70cd0c7ab1713696 https://repo1.maven.org/maven2/com/fasterxml/jackson/datatype/jackson-datatype-jdk8/2.18.9/jackson-datatype-jdk8-2.18.9.jar /deps/jackson-datatype-jdk8-2.18.9.jar
ADD --checksum=sha256:1b35df59d068f97e7b89e1cc2244644ffeadbf31aff970dc112fff0cabba8e9c https://repo1.maven.org/maven2/com/fasterxml/jackson/datatype/jackson-datatype-jsr310/2.18.9/jackson-datatype-jsr310-2.18.9.jar /deps/jackson-datatype-jsr310-2.18.9.jar
ADD --checksum=sha256:5fe3987097c035c9545ccd794a00f8c27684f4fa1fc7f8467c1479789c2b0e2d https://repo1.maven.org/maven2/com/fasterxml/jackson/module/jackson-module-kotlin/2.18.9/jackson-module-kotlin-2.18.9.jar /deps/jackson-module-kotlin-2.18.9.jar
ADD --checksum=sha256:ade4aeb301db4028ac6bcba016c31405677e37aae6eebaf13c99de3fdb3531b4 https://repo1.maven.org/maven2/com/github/victools/jsonschema-generator/4.38.0/jsonschema-generator-4.38.0.jar /deps/jsonschema-generator-4.38.0.jar
ADD --checksum=sha256:36fbd3f1c27379c3ba8420ac2cb0b42411f7bc3b3df8bdd11d8d7e024a1c28ca https://repo1.maven.org/maven2/com/github/victools/jsonschema-module-jackson/4.38.0/jsonschema-module-jackson-4.38.0.jar /deps/jsonschema-module-jackson-4.38.0.jar
ADD --checksum=sha256:b76c0df657bcf88cca46d7ad540938552e10127a7c28d2136f62b631666997c1 https://repo1.maven.org/maven2/com/github/victools/jsonschema-module-swagger-2/4.38.0/jsonschema-module-swagger-2-4.38.0.jar /deps/jsonschema-module-swagger-2-4.38.0.jar
ADD --checksum=sha256:d9f3af3974fa64cd0f0f34238f40d9898abf7df19ca15849e1978f5beb818cb6 https://repo1.maven.org/maven2/com/google/errorprone/error_prone_annotations/2.33.0/error_prone_annotations-2.33.0.jar /deps/error_prone_annotations-2.33.0.jar
ADD --checksum=sha256:03099499f24da80bdc352bb8c5d0a06b81aed7e3945b3c73395972ec29a0f6b8 https://repo1.maven.org/maven2/com/openai/openai-java/4.114.0/openai-java-4.114.0.jar /deps/openai-java-4.114.0.jar
ADD --checksum=sha256:8796affaf33898e8982345957e043c0c011d4707e904cff7d5a4239358b67aa5 https://repo1.maven.org/maven2/com/openai/openai-java-client-okhttp/4.114.0/openai-java-client-okhttp-4.114.0.jar /deps/openai-java-client-okhttp-4.114.0.jar
ADD --checksum=sha256:f2f5ed074939d76d04cc1ded377d189b48a6adbe50f8dd9a46165760df930ab1 https://repo1.maven.org/maven2/com/openai/openai-java-core/4.114.0/openai-java-core-4.114.0.jar /deps/openai-java-core-4.114.0.jar
ADD --checksum=sha256:b1050081b14bb7a3a7e55a4d3ef01b5dcfabc453b4573a4fc019767191d5f4e0 https://repo1.maven.org/maven2/com/squareup/okhttp3/okhttp/4.12.0/okhttp-4.12.0.jar /deps/okhttp-4.12.0.jar
ADD --checksum=sha256:8e63292e5c53bb93c4a6b0c213e79f15990fed250c1340f1c343880e1c9c39b5 https://repo1.maven.org/maven2/com/squareup/okio/okio/3.6.0/okio-3.6.0.jar /deps/okio-3.6.0.jar
ADD --checksum=sha256:67543f0736fc422ae927ed0e504b98bc5e269fda0d3500579337cb713da28412 https://repo1.maven.org/maven2/com/squareup/okio/okio-jvm/3.6.0/okio-jvm-3.6.0.jar /deps/okio-jvm-3.6.0.jar
ADD --checksum=sha256:5bef3ea2b9e80c5e8d03151ca1609bd75fd1e264863bf3e2f8d538392c0f2c38 https://repo1.maven.org/maven2/io/netty/netty-buffer/4.1.138.Final/netty-buffer-4.1.138.Final.jar /deps/netty-buffer-4.1.138.Final.jar
ADD --checksum=sha256:21b9b7717da9ed7034c7a9ef4fcea4a08825e8f52d775da4d898364edf99327f https://repo1.maven.org/maven2/io/netty/netty-codec/4.1.138.Final/netty-codec-4.1.138.Final.jar /deps/netty-codec-4.1.138.Final.jar
ADD --checksum=sha256:7d9000e53c8e37504be42b8dd7b646a7d1c73ad2cf801527fe3c6301880fe06f https://repo1.maven.org/maven2/io/netty/netty-codec-http/4.1.138.Final/netty-codec-http-4.1.138.Final.jar /deps/netty-codec-http-4.1.138.Final.jar
ADD --checksum=sha256:c7521231535c252903d9e424e162f789b5b55b0b0799628ea466a9b3daf49dae https://repo1.maven.org/maven2/io/netty/netty-codec-http2/4.1.138.Final/netty-codec-http2-4.1.138.Final.jar /deps/netty-codec-http2-4.1.138.Final.jar
ADD --checksum=sha256:b4ebb8fa44cd5790731928a83fd0f25a530e41c407c093bef4a0196db30b693f https://repo1.maven.org/maven2/io/netty/netty-common/4.1.138.Final/netty-common-4.1.138.Final.jar /deps/netty-common-4.1.138.Final.jar
ADD --checksum=sha256:a79fb814e029db17da82baea25a0340172af2c59f107fd20b394c1fa28680f21 https://repo1.maven.org/maven2/io/netty/netty-handler/4.1.138.Final/netty-handler-4.1.138.Final.jar /deps/netty-handler-4.1.138.Final.jar
ADD --checksum=sha256:50c338a0e5c9997513e738f0fcb47d579a9e8852d317ba367f5d141e210187c0 https://repo1.maven.org/maven2/io/netty/netty-resolver/4.1.138.Final/netty-resolver-4.1.138.Final.jar /deps/netty-resolver-4.1.138.Final.jar
ADD --checksum=sha256:6c064c1cae4d410b920abfc07959a49db1b4778a9547614373e97d31cab0cad6 https://repo1.maven.org/maven2/io/netty/netty-transport/4.1.138.Final/netty-transport-4.1.138.Final.jar /deps/netty-transport-4.1.138.Final.jar
ADD --checksum=sha256:a3caf181f3af1665a7cd8b5d409ffe425308da49bf9297482df3942411a7707c https://repo1.maven.org/maven2/io/netty/netty-transport-classes-epoll/4.1.138.Final/netty-transport-classes-epoll-4.1.138.Final.jar /deps/netty-transport-classes-epoll-4.1.138.Final.jar
ADD --checksum=sha256:8d1ada8f185d6f6da4cd79f9daeef39f1db49908cfec8bc2a1fb602458aa2341 https://repo1.maven.org/maven2/io/netty/netty-transport-native-unix-common/4.1.138.Final/netty-transport-native-unix-common-4.1.138.Final.jar /deps/netty-transport-native-unix-common-4.1.138.Final.jar
ADD --checksum=sha256:8cb2155211480e5fbd24388a6dc81baeea6dd50f8fcc6504cf4f39e4e3acf96c https://repo1.maven.org/maven2/io/swagger/core/v3/swagger-annotations/2.2.31/swagger-annotations-2.2.31.jar /deps/swagger-annotations-2.2.31.jar
ADD --checksum=sha256:bdef5f8841145cd76c4c605ff301bc840eea0d5292332b7b892a93316c0d8ee1 https://repo1.maven.org/maven2/org/apache/httpcomponents/client5/httpclient5/5.6.4/httpclient5-5.6.4.jar /deps/httpclient5-5.6.4.jar
ADD --checksum=sha256:18bfbbabb478dfb67f31aeaf428c387f3c3df654582e1309f708ee1f3086830a https://repo1.maven.org/maven2/org/apache/httpcomponents/core5/httpcore5/5.4.3/httpcore5-5.4.3.jar /deps/httpcore5-5.4.3.jar
ADD --checksum=sha256:c7db7026b8e2dea39132b04a6069f6671e2858309b20a146ec5c7dd6ed73a0b6 https://repo1.maven.org/maven2/org/apache/httpcomponents/core5/httpcore5-h2/5.4.3/httpcore5-h2-5.4.3.jar /deps/httpcore5-h2-5.4.3.jar
ADD --checksum=sha256:ace2a10dc8e2d5fd34925ecac03e4988b2c0f851650c94b8cef49ba1bd111478 https://repo1.maven.org/maven2/org/jetbrains/annotations/13.0/annotations-13.0.jar /deps/annotations-13.0.jar
ADD --checksum=sha256:531e3c3f9b0c45f9a21f1642174453066a1066bec0190254a6331b331814ab8b https://repo1.maven.org/maven2/org/jetbrains/kotlin/kotlin-reflect/1.8.20/kotlin-reflect-1.8.20.jar /deps/kotlin-reflect-1.8.20.jar
ADD --checksum=sha256:c77bef8774640b9fb9d6e217459ff220dae59878beb7d2e4b430506feffc654e https://repo1.maven.org/maven2/org/jetbrains/kotlin/kotlin-stdlib/1.8.0/kotlin-stdlib-1.8.0.jar /deps/kotlin-stdlib-1.8.0.jar
ADD --checksum=sha256:78ef93b59e603cc0fe51def9bd4c037b07cbace3b3b7806d1a490a42bc1f4cb2 https://repo1.maven.org/maven2/org/jetbrains/kotlin/kotlin-stdlib-common/1.8.0/kotlin-stdlib-common-1.8.0.jar /deps/kotlin-stdlib-common-1.8.0.jar
ADD --checksum=sha256:4c889d1d9803f5f2eb6c1592a6b7e62369ac7660c9eee15aba16fec059163666 https://repo1.maven.org/maven2/org/jetbrains/kotlin/kotlin-stdlib-jdk7/1.8.0/kotlin-stdlib-jdk7-1.8.0.jar /deps/kotlin-stdlib-jdk7-1.8.0.jar
ADD --checksum=sha256:05b62804441b0c9a1920b6b7d5cf7329a4e24b6258478e32b1f046ca01900946 https://repo1.maven.org/maven2/org/jetbrains/kotlin/kotlin-stdlib-jdk8/1.8.0/kotlin-stdlib-jdk8-1.8.0.jar /deps/kotlin-stdlib-jdk8-1.8.0.jar
ADD --checksum=sha256:f75ca597789b3dac58f61857b9ac2e1034a68fa672db35055a8fb4509e325f28 https://repo1.maven.org/maven2/org/reactivestreams/reactive-streams/1.0.4/reactive-streams-1.0.4.jar /deps/reactive-streams-1.0.4.jar
ADD --checksum=sha256:d3ef575e3e4979678dc01bf1dcce51021493b4d11fb7f1be8ad982877c16a1c0 https://repo1.maven.org/maven2/org/slf4j/slf4j-api/1.7.36/slf4j-api-1.7.36.jar /deps/slf4j-api-1.7.36.jar
ADD --checksum=sha256:6d0e7a139c4e5120a3bf422295696c7dc8484713f03960d6c2337aca52f91a39 https://repo1.maven.org/maven2/software/amazon/awssdk/annotations/2.59.10/annotations-2.59.10.jar /deps/annotations-2.59.10.jar
ADD --checksum=sha256:d53da9a31d79a5da90bc34799fe31f8b6f2a57347783ea7c7f461693f48b9fbf https://repo1.maven.org/maven2/software/amazon/awssdk/apache5-client/2.59.10/apache5-client-2.59.10.jar /deps/apache5-client-2.59.10.jar
ADD --checksum=sha256:28154c62bb714d26110d95bb55495292f1eafc06b840e1e5122ab4eb5bcb911f https://repo1.maven.org/maven2/software/amazon/awssdk/auth/2.59.10/auth-2.59.10.jar /deps/auth-2.59.10.jar
ADD --checksum=sha256:322a0ebc8e9d59843a818aeea62223b15d2cf114e920cb7016616501aa13b64b https://repo1.maven.org/maven2/software/amazon/awssdk/aws-core/2.59.10/aws-core-2.59.10.jar /deps/aws-core-2.59.10.jar
ADD --checksum=sha256:e9f96c217180a03bfc1249739f2a6c5c2a52a3e2e00cdb2e54ad2ef029af03c5 https://repo1.maven.org/maven2/software/amazon/awssdk/aws-json-protocol/2.59.10/aws-json-protocol-2.59.10.jar /deps/aws-json-protocol-2.59.10.jar
ADD --checksum=sha256:7da7eadaa087fb4395563d165ebc85cfefdd5cee764116e99f6f9981963983ca https://repo1.maven.org/maven2/software/amazon/awssdk/bedrockruntime/2.59.10/bedrockruntime-2.59.10.jar /deps/bedrockruntime-2.59.10.jar
ADD --checksum=sha256:aa263feb649c375312ff059753db30620f093060758a211ab2e8e5586d26e862 https://repo1.maven.org/maven2/software/amazon/awssdk/checksums/2.59.10/checksums-2.59.10.jar /deps/checksums-2.59.10.jar
ADD --checksum=sha256:7a40c47626651b10259fa05d6ffd06307418d10f71d9ca6593c5801b0ba6eeab https://repo1.maven.org/maven2/software/amazon/awssdk/checksums-spi/2.59.10/checksums-spi-2.59.10.jar /deps/checksums-spi-2.59.10.jar
ADD --checksum=sha256:6b8f0e170af164891d1dd73cb31137ea108df149c65266a5840e84fabcfc675f https://repo1.maven.org/maven2/software/amazon/awssdk/endpoints-spi/2.59.10/endpoints-spi-2.59.10.jar /deps/endpoints-spi-2.59.10.jar
ADD --checksum=sha256:8266f1e8107220eee556c3eda9caf79965a9b6997b74eb28c3150b611cc182e6 https://repo1.maven.org/maven2/software/amazon/awssdk/eventstream/2.59.10/eventstream-2.59.10.jar /deps/eventstream-2.59.10.jar
ADD --checksum=sha256:037c111c2886d54718db0530f6da06ee26f8815e953107c35c537bee59dd1dd4 https://repo1.maven.org/maven2/software/amazon/awssdk/http-auth/2.59.10/http-auth-2.59.10.jar /deps/http-auth-2.59.10.jar
ADD --checksum=sha256:5cff4e6b102b45386985507232857cb8eb5b02eae397c08c72d881f6151cd438 https://repo1.maven.org/maven2/software/amazon/awssdk/http-auth-aws/2.59.10/http-auth-aws-2.59.10.jar /deps/http-auth-aws-2.59.10.jar
ADD --checksum=sha256:49defb77fb71e107664fea8c0275d9d27cf95648bcd9e32f381295f0e77eb019 https://repo1.maven.org/maven2/software/amazon/awssdk/http-auth-aws-eventstream/2.59.10/http-auth-aws-eventstream-2.59.10.jar /deps/http-auth-aws-eventstream-2.59.10.jar
ADD --checksum=sha256:38678d7cd02ee9c7725b36569f068bcdd5baf3213e9d2cfb9f1bc07da74ac5a2 https://repo1.maven.org/maven2/software/amazon/awssdk/http-auth-spi/2.59.10/http-auth-spi-2.59.10.jar /deps/http-auth-spi-2.59.10.jar
ADD --checksum=sha256:1b089ac5427455579f364c014f690aee77114c98a8cc5ce8e15b50263f8fc0d0 https://repo1.maven.org/maven2/software/amazon/awssdk/http-client-spi/2.59.10/http-client-spi-2.59.10.jar /deps/http-client-spi-2.59.10.jar
ADD --checksum=sha256:fc5f4df875c18ec689a76cb1c035251437e158d3d51d0b07cd87b0ad794bc3f1 https://repo1.maven.org/maven2/software/amazon/awssdk/identity-spi/2.59.10/identity-spi-2.59.10.jar /deps/identity-spi-2.59.10.jar
ADD --checksum=sha256:b38dcb5ed54f362c76e95816b6ead6bd86dd527788e955d5942508f015110f5e https://repo1.maven.org/maven2/software/amazon/awssdk/json-utils/2.59.10/json-utils-2.59.10.jar /deps/json-utils-2.59.10.jar
ADD --checksum=sha256:525382522d861769576e63ed4bf80d4029201e33494a04c3ca391373773450a9 https://repo1.maven.org/maven2/software/amazon/awssdk/metrics-spi/2.59.10/metrics-spi-2.59.10.jar /deps/metrics-spi-2.59.10.jar
ADD --checksum=sha256:75be3a08be9ae7575324a73db9ac0913f64dc87f9d0a6ae8334ba7e06a3df7f6 https://repo1.maven.org/maven2/software/amazon/awssdk/netty-nio-client/2.59.10/netty-nio-client-2.59.10.jar /deps/netty-nio-client-2.59.10.jar
ADD --checksum=sha256:08bd23ad56d4ac5516ce70011f881f7231fc9624dba8e863385edffe09747eee https://repo1.maven.org/maven2/software/amazon/awssdk/profiles/2.59.10/profiles-2.59.10.jar /deps/profiles-2.59.10.jar
ADD --checksum=sha256:8db07cb78c57b84e1d3f0f5a58e3bae17338df050287843014790f18021a7c4c https://repo1.maven.org/maven2/software/amazon/awssdk/protocol-core/2.59.10/protocol-core-2.59.10.jar /deps/protocol-core-2.59.10.jar
ADD --checksum=sha256:a87f1d1acadec1efa638345d5776200444b0487d48ff55695a78da0a477c19a1 https://repo1.maven.org/maven2/software/amazon/awssdk/regions/2.59.10/regions-2.59.10.jar /deps/regions-2.59.10.jar
ADD --checksum=sha256:0e824c62e3b019d1d8718377ce6493b1516cb24050a1d1f3590451ac9418f5e7 https://repo1.maven.org/maven2/software/amazon/awssdk/retries/2.59.10/retries-2.59.10.jar /deps/retries-2.59.10.jar
ADD --checksum=sha256:7c65a0a0bc2852e8c3b5be2daf5755116db8c04ef7dff200d90c69c8722a2983 https://repo1.maven.org/maven2/software/amazon/awssdk/retries-spi/2.59.10/retries-spi-2.59.10.jar /deps/retries-spi-2.59.10.jar
ADD --checksum=sha256:016979fcf5c90484a0aab448a0977a0c60632b12199a1f1dbe42cd833ac6241d https://repo1.maven.org/maven2/software/amazon/awssdk/sdk-core/2.59.10/sdk-core-2.59.10.jar /deps/sdk-core-2.59.10.jar
ADD --checksum=sha256:cf4e68806c2764fbbb89f7b55c97b21bf6b60cd3243644bcdb6e5d7246e53849 https://repo1.maven.org/maven2/software/amazon/awssdk/third-party-jackson-core/2.59.10/third-party-jackson-core-2.59.10.jar /deps/third-party-jackson-core-2.59.10.jar
ADD --checksum=sha256:f1272980bfc5a124be307a897b13df71e6cfe57ef72cd1c3d2d2702dbd86c923 https://repo1.maven.org/maven2/software/amazon/awssdk/utils/2.59.10/utils-2.59.10.jar /deps/utils-2.59.10.jar
ADD --checksum=sha256:b16e53a645882b330eb18464f9bdf22159a790fe68fa64506bcb6efe5b1f09a0 https://repo1.maven.org/maven2/software/amazon/awssdk/utils-lite/2.59.10/utils-lite-2.59.10.jar /deps/utils-lite-2.59.10.jar

# The jars of the oldest series the agent traces (pom-openai-1.xml: 1.1.0, with the same AWS SDK).
FROM scratch AS deps-1
ADD --checksum=sha256:b7f9df5dac9a85f47fdb2769455ee8ba9cf2fe9b7c4cf636e0aec83479d7882f https://repo1.maven.org/maven2/com/fasterxml/jackson/core/jackson-annotations/2.18.1/jackson-annotations-2.18.1.jar /deps/jackson-annotations-2.18.1.jar
ADD --checksum=sha256:ebe19596ad19f7a0514c8bb8f7b0acf85239a4eff5ae03229e9760d268d29c22 https://repo1.maven.org/maven2/com/fasterxml/jackson/core/jackson-core/2.18.1/jackson-core-2.18.1.jar /deps/jackson-core-2.18.1.jar
ADD --checksum=sha256:711bc3bf86d31d02968b9279efb07a6ad60adfc0baa0e9fe66d71a0ac2556234 https://repo1.maven.org/maven2/com/fasterxml/jackson/core/jackson-databind/2.18.1/jackson-databind-2.18.1.jar /deps/jackson-databind-2.18.1.jar
ADD --checksum=sha256:b3b106ba25460a628141ab8aee63cf802f8e638448e0e5b6d0424850eac623d1 https://repo1.maven.org/maven2/com/fasterxml/jackson/datatype/jackson-datatype-jdk8/2.18.1/jackson-datatype-jdk8-2.18.1.jar /deps/jackson-datatype-jdk8-2.18.1.jar
ADD --checksum=sha256:6f79c87613bd00b1ffdebc78d235cb9f3dcd761977fbf87c1b77017828ae895f https://repo1.maven.org/maven2/com/fasterxml/jackson/datatype/jackson-datatype-jsr310/2.18.1/jackson-datatype-jsr310-2.18.1.jar /deps/jackson-datatype-jsr310-2.18.1.jar
ADD --checksum=sha256:c3ea6329e30a436245031bce512c63d16d1c0433993abeef6ac97d1d143c369d https://repo1.maven.org/maven2/com/fasterxml/jackson/module/jackson-module-kotlin/2.18.1/jackson-module-kotlin-2.18.1.jar /deps/jackson-module-kotlin-2.18.1.jar
ADD --checksum=sha256:d9f3af3974fa64cd0f0f34238f40d9898abf7df19ca15849e1978f5beb818cb6 https://repo1.maven.org/maven2/com/google/errorprone/error_prone_annotations/2.33.0/error_prone_annotations-2.33.0.jar /deps/error_prone_annotations-2.33.0.jar
ADD --checksum=sha256:dbb6a5cb93347d008c62d2d91cf518f41e27795db618a5cf1fab6a485c95680b https://repo1.maven.org/maven2/com/openai/openai-java/1.1.0/openai-java-1.1.0.jar /deps/openai-java-1.1.0.jar
ADD --checksum=sha256:652ca77bc4df12ce5f9d8b2256c614a8941d87b6e68643a0da5ad69dd8c1d549 https://repo1.maven.org/maven2/com/openai/openai-java-client-okhttp/1.1.0/openai-java-client-okhttp-1.1.0.jar /deps/openai-java-client-okhttp-1.1.0.jar
ADD --checksum=sha256:419245e66d4bcb18744e9c50734e1e866f4349b60880b50b69a772f243438a6e https://repo1.maven.org/maven2/com/openai/openai-java-core/1.1.0/openai-java-core-1.1.0.jar /deps/openai-java-core-1.1.0.jar
ADD --checksum=sha256:f3e8d5f0903c250c2b55d2f47fcfe008e80634385da8385161c7a63aaed0c74c https://repo1.maven.org/maven2/com/squareup/okhttp3/logging-interceptor/4.12.0/logging-interceptor-4.12.0.jar /deps/logging-interceptor-4.12.0.jar
ADD --checksum=sha256:b1050081b14bb7a3a7e55a4d3ef01b5dcfabc453b4573a4fc019767191d5f4e0 https://repo1.maven.org/maven2/com/squareup/okhttp3/okhttp/4.12.0/okhttp-4.12.0.jar /deps/okhttp-4.12.0.jar
ADD --checksum=sha256:8e63292e5c53bb93c4a6b0c213e79f15990fed250c1340f1c343880e1c9c39b5 https://repo1.maven.org/maven2/com/squareup/okio/okio/3.6.0/okio-3.6.0.jar /deps/okio-3.6.0.jar
ADD --checksum=sha256:67543f0736fc422ae927ed0e504b98bc5e269fda0d3500579337cb713da28412 https://repo1.maven.org/maven2/com/squareup/okio/okio-jvm/3.6.0/okio-jvm-3.6.0.jar /deps/okio-jvm-3.6.0.jar
ADD --checksum=sha256:5bef3ea2b9e80c5e8d03151ca1609bd75fd1e264863bf3e2f8d538392c0f2c38 https://repo1.maven.org/maven2/io/netty/netty-buffer/4.1.138.Final/netty-buffer-4.1.138.Final.jar /deps/netty-buffer-4.1.138.Final.jar
ADD --checksum=sha256:21b9b7717da9ed7034c7a9ef4fcea4a08825e8f52d775da4d898364edf99327f https://repo1.maven.org/maven2/io/netty/netty-codec/4.1.138.Final/netty-codec-4.1.138.Final.jar /deps/netty-codec-4.1.138.Final.jar
ADD --checksum=sha256:7d9000e53c8e37504be42b8dd7b646a7d1c73ad2cf801527fe3c6301880fe06f https://repo1.maven.org/maven2/io/netty/netty-codec-http/4.1.138.Final/netty-codec-http-4.1.138.Final.jar /deps/netty-codec-http-4.1.138.Final.jar
ADD --checksum=sha256:c7521231535c252903d9e424e162f789b5b55b0b0799628ea466a9b3daf49dae https://repo1.maven.org/maven2/io/netty/netty-codec-http2/4.1.138.Final/netty-codec-http2-4.1.138.Final.jar /deps/netty-codec-http2-4.1.138.Final.jar
ADD --checksum=sha256:b4ebb8fa44cd5790731928a83fd0f25a530e41c407c093bef4a0196db30b693f https://repo1.maven.org/maven2/io/netty/netty-common/4.1.138.Final/netty-common-4.1.138.Final.jar /deps/netty-common-4.1.138.Final.jar
ADD --checksum=sha256:a79fb814e029db17da82baea25a0340172af2c59f107fd20b394c1fa28680f21 https://repo1.maven.org/maven2/io/netty/netty-handler/4.1.138.Final/netty-handler-4.1.138.Final.jar /deps/netty-handler-4.1.138.Final.jar
ADD --checksum=sha256:50c338a0e5c9997513e738f0fcb47d579a9e8852d317ba367f5d141e210187c0 https://repo1.maven.org/maven2/io/netty/netty-resolver/4.1.138.Final/netty-resolver-4.1.138.Final.jar /deps/netty-resolver-4.1.138.Final.jar
ADD --checksum=sha256:6c064c1cae4d410b920abfc07959a49db1b4778a9547614373e97d31cab0cad6 https://repo1.maven.org/maven2/io/netty/netty-transport/4.1.138.Final/netty-transport-4.1.138.Final.jar /deps/netty-transport-4.1.138.Final.jar
ADD --checksum=sha256:a3caf181f3af1665a7cd8b5d409ffe425308da49bf9297482df3942411a7707c https://repo1.maven.org/maven2/io/netty/netty-transport-classes-epoll/4.1.138.Final/netty-transport-classes-epoll-4.1.138.Final.jar /deps/netty-transport-classes-epoll-4.1.138.Final.jar
ADD --checksum=sha256:8d1ada8f185d6f6da4cd79f9daeef39f1db49908cfec8bc2a1fb602458aa2341 https://repo1.maven.org/maven2/io/netty/netty-transport-native-unix-common/4.1.138.Final/netty-transport-native-unix-common-4.1.138.Final.jar /deps/netty-transport-native-unix-common-4.1.138.Final.jar
ADD --checksum=sha256:bdef5f8841145cd76c4c605ff301bc840eea0d5292332b7b892a93316c0d8ee1 https://repo1.maven.org/maven2/org/apache/httpcomponents/client5/httpclient5/5.6.4/httpclient5-5.6.4.jar /deps/httpclient5-5.6.4.jar
ADD --checksum=sha256:18bfbbabb478dfb67f31aeaf428c387f3c3df654582e1309f708ee1f3086830a https://repo1.maven.org/maven2/org/apache/httpcomponents/core5/httpcore5/5.4.3/httpcore5-5.4.3.jar /deps/httpcore5-5.4.3.jar
ADD --checksum=sha256:c7db7026b8e2dea39132b04a6069f6671e2858309b20a146ec5c7dd6ed73a0b6 https://repo1.maven.org/maven2/org/apache/httpcomponents/core5/httpcore5-h2/5.4.3/httpcore5-h2-5.4.3.jar /deps/httpcore5-h2-5.4.3.jar
ADD --checksum=sha256:ace2a10dc8e2d5fd34925ecac03e4988b2c0f851650c94b8cef49ba1bd111478 https://repo1.maven.org/maven2/org/jetbrains/annotations/13.0/annotations-13.0.jar /deps/annotations-13.0.jar
ADD --checksum=sha256:99672410459045090d062a0194ed87008e2371f06946b6bfa7287c697f924bea https://repo1.maven.org/maven2/org/jetbrains/kotlin/kotlin-reflect/1.8.10/kotlin-reflect-1.8.10.jar /deps/kotlin-reflect-1.8.10.jar
ADD --checksum=sha256:c77bef8774640b9fb9d6e217459ff220dae59878beb7d2e4b430506feffc654e https://repo1.maven.org/maven2/org/jetbrains/kotlin/kotlin-stdlib/1.8.0/kotlin-stdlib-1.8.0.jar /deps/kotlin-stdlib-1.8.0.jar
ADD --checksum=sha256:78ef93b59e603cc0fe51def9bd4c037b07cbace3b3b7806d1a490a42bc1f4cb2 https://repo1.maven.org/maven2/org/jetbrains/kotlin/kotlin-stdlib-common/1.8.0/kotlin-stdlib-common-1.8.0.jar /deps/kotlin-stdlib-common-1.8.0.jar
ADD --checksum=sha256:4c889d1d9803f5f2eb6c1592a6b7e62369ac7660c9eee15aba16fec059163666 https://repo1.maven.org/maven2/org/jetbrains/kotlin/kotlin-stdlib-jdk7/1.8.0/kotlin-stdlib-jdk7-1.8.0.jar /deps/kotlin-stdlib-jdk7-1.8.0.jar
ADD --checksum=sha256:05b62804441b0c9a1920b6b7d5cf7329a4e24b6258478e32b1f046ca01900946 https://repo1.maven.org/maven2/org/jetbrains/kotlin/kotlin-stdlib-jdk8/1.8.0/kotlin-stdlib-jdk8-1.8.0.jar /deps/kotlin-stdlib-jdk8-1.8.0.jar
ADD --checksum=sha256:f75ca597789b3dac58f61857b9ac2e1034a68fa672db35055a8fb4509e325f28 https://repo1.maven.org/maven2/org/reactivestreams/reactive-streams/1.0.4/reactive-streams-1.0.4.jar /deps/reactive-streams-1.0.4.jar
ADD --checksum=sha256:d3ef575e3e4979678dc01bf1dcce51021493b4d11fb7f1be8ad982877c16a1c0 https://repo1.maven.org/maven2/org/slf4j/slf4j-api/1.7.36/slf4j-api-1.7.36.jar /deps/slf4j-api-1.7.36.jar
ADD --checksum=sha256:6d0e7a139c4e5120a3bf422295696c7dc8484713f03960d6c2337aca52f91a39 https://repo1.maven.org/maven2/software/amazon/awssdk/annotations/2.59.10/annotations-2.59.10.jar /deps/annotations-2.59.10.jar
ADD --checksum=sha256:d53da9a31d79a5da90bc34799fe31f8b6f2a57347783ea7c7f461693f48b9fbf https://repo1.maven.org/maven2/software/amazon/awssdk/apache5-client/2.59.10/apache5-client-2.59.10.jar /deps/apache5-client-2.59.10.jar
ADD --checksum=sha256:28154c62bb714d26110d95bb55495292f1eafc06b840e1e5122ab4eb5bcb911f https://repo1.maven.org/maven2/software/amazon/awssdk/auth/2.59.10/auth-2.59.10.jar /deps/auth-2.59.10.jar
ADD --checksum=sha256:322a0ebc8e9d59843a818aeea62223b15d2cf114e920cb7016616501aa13b64b https://repo1.maven.org/maven2/software/amazon/awssdk/aws-core/2.59.10/aws-core-2.59.10.jar /deps/aws-core-2.59.10.jar
ADD --checksum=sha256:e9f96c217180a03bfc1249739f2a6c5c2a52a3e2e00cdb2e54ad2ef029af03c5 https://repo1.maven.org/maven2/software/amazon/awssdk/aws-json-protocol/2.59.10/aws-json-protocol-2.59.10.jar /deps/aws-json-protocol-2.59.10.jar
ADD --checksum=sha256:7da7eadaa087fb4395563d165ebc85cfefdd5cee764116e99f6f9981963983ca https://repo1.maven.org/maven2/software/amazon/awssdk/bedrockruntime/2.59.10/bedrockruntime-2.59.10.jar /deps/bedrockruntime-2.59.10.jar
ADD --checksum=sha256:aa263feb649c375312ff059753db30620f093060758a211ab2e8e5586d26e862 https://repo1.maven.org/maven2/software/amazon/awssdk/checksums/2.59.10/checksums-2.59.10.jar /deps/checksums-2.59.10.jar
ADD --checksum=sha256:7a40c47626651b10259fa05d6ffd06307418d10f71d9ca6593c5801b0ba6eeab https://repo1.maven.org/maven2/software/amazon/awssdk/checksums-spi/2.59.10/checksums-spi-2.59.10.jar /deps/checksums-spi-2.59.10.jar
ADD --checksum=sha256:6b8f0e170af164891d1dd73cb31137ea108df149c65266a5840e84fabcfc675f https://repo1.maven.org/maven2/software/amazon/awssdk/endpoints-spi/2.59.10/endpoints-spi-2.59.10.jar /deps/endpoints-spi-2.59.10.jar
ADD --checksum=sha256:8266f1e8107220eee556c3eda9caf79965a9b6997b74eb28c3150b611cc182e6 https://repo1.maven.org/maven2/software/amazon/awssdk/eventstream/2.59.10/eventstream-2.59.10.jar /deps/eventstream-2.59.10.jar
ADD --checksum=sha256:037c111c2886d54718db0530f6da06ee26f8815e953107c35c537bee59dd1dd4 https://repo1.maven.org/maven2/software/amazon/awssdk/http-auth/2.59.10/http-auth-2.59.10.jar /deps/http-auth-2.59.10.jar
ADD --checksum=sha256:5cff4e6b102b45386985507232857cb8eb5b02eae397c08c72d881f6151cd438 https://repo1.maven.org/maven2/software/amazon/awssdk/http-auth-aws/2.59.10/http-auth-aws-2.59.10.jar /deps/http-auth-aws-2.59.10.jar
ADD --checksum=sha256:49defb77fb71e107664fea8c0275d9d27cf95648bcd9e32f381295f0e77eb019 https://repo1.maven.org/maven2/software/amazon/awssdk/http-auth-aws-eventstream/2.59.10/http-auth-aws-eventstream-2.59.10.jar /deps/http-auth-aws-eventstream-2.59.10.jar
ADD --checksum=sha256:38678d7cd02ee9c7725b36569f068bcdd5baf3213e9d2cfb9f1bc07da74ac5a2 https://repo1.maven.org/maven2/software/amazon/awssdk/http-auth-spi/2.59.10/http-auth-spi-2.59.10.jar /deps/http-auth-spi-2.59.10.jar
ADD --checksum=sha256:1b089ac5427455579f364c014f690aee77114c98a8cc5ce8e15b50263f8fc0d0 https://repo1.maven.org/maven2/software/amazon/awssdk/http-client-spi/2.59.10/http-client-spi-2.59.10.jar /deps/http-client-spi-2.59.10.jar
ADD --checksum=sha256:fc5f4df875c18ec689a76cb1c035251437e158d3d51d0b07cd87b0ad794bc3f1 https://repo1.maven.org/maven2/software/amazon/awssdk/identity-spi/2.59.10/identity-spi-2.59.10.jar /deps/identity-spi-2.59.10.jar
ADD --checksum=sha256:b38dcb5ed54f362c76e95816b6ead6bd86dd527788e955d5942508f015110f5e https://repo1.maven.org/maven2/software/amazon/awssdk/json-utils/2.59.10/json-utils-2.59.10.jar /deps/json-utils-2.59.10.jar
ADD --checksum=sha256:525382522d861769576e63ed4bf80d4029201e33494a04c3ca391373773450a9 https://repo1.maven.org/maven2/software/amazon/awssdk/metrics-spi/2.59.10/metrics-spi-2.59.10.jar /deps/metrics-spi-2.59.10.jar
ADD --checksum=sha256:75be3a08be9ae7575324a73db9ac0913f64dc87f9d0a6ae8334ba7e06a3df7f6 https://repo1.maven.org/maven2/software/amazon/awssdk/netty-nio-client/2.59.10/netty-nio-client-2.59.10.jar /deps/netty-nio-client-2.59.10.jar
ADD --checksum=sha256:08bd23ad56d4ac5516ce70011f881f7231fc9624dba8e863385edffe09747eee https://repo1.maven.org/maven2/software/amazon/awssdk/profiles/2.59.10/profiles-2.59.10.jar /deps/profiles-2.59.10.jar
ADD --checksum=sha256:8db07cb78c57b84e1d3f0f5a58e3bae17338df050287843014790f18021a7c4c https://repo1.maven.org/maven2/software/amazon/awssdk/protocol-core/2.59.10/protocol-core-2.59.10.jar /deps/protocol-core-2.59.10.jar
ADD --checksum=sha256:a87f1d1acadec1efa638345d5776200444b0487d48ff55695a78da0a477c19a1 https://repo1.maven.org/maven2/software/amazon/awssdk/regions/2.59.10/regions-2.59.10.jar /deps/regions-2.59.10.jar
ADD --checksum=sha256:0e824c62e3b019d1d8718377ce6493b1516cb24050a1d1f3590451ac9418f5e7 https://repo1.maven.org/maven2/software/amazon/awssdk/retries/2.59.10/retries-2.59.10.jar /deps/retries-2.59.10.jar
ADD --checksum=sha256:7c65a0a0bc2852e8c3b5be2daf5755116db8c04ef7dff200d90c69c8722a2983 https://repo1.maven.org/maven2/software/amazon/awssdk/retries-spi/2.59.10/retries-spi-2.59.10.jar /deps/retries-spi-2.59.10.jar
ADD --checksum=sha256:016979fcf5c90484a0aab448a0977a0c60632b12199a1f1dbe42cd833ac6241d https://repo1.maven.org/maven2/software/amazon/awssdk/sdk-core/2.59.10/sdk-core-2.59.10.jar /deps/sdk-core-2.59.10.jar
ADD --checksum=sha256:cf4e68806c2764fbbb89f7b55c97b21bf6b60cd3243644bcdb6e5d7246e53849 https://repo1.maven.org/maven2/software/amazon/awssdk/third-party-jackson-core/2.59.10/third-party-jackson-core-2.59.10.jar /deps/third-party-jackson-core-2.59.10.jar
ADD --checksum=sha256:f1272980bfc5a124be307a897b13df71e6cfe57ef72cd1c3d2d2702dbd86c923 https://repo1.maven.org/maven2/software/amazon/awssdk/utils/2.59.10/utils-2.59.10.jar /deps/utils-2.59.10.jar
ADD --checksum=sha256:b16e53a645882b330eb18464f9bdf22159a790fe68fa64506bcb6efe5b1f09a0 https://repo1.maven.org/maven2/software/amazon/awssdk/utils-lite/2.59.10/utils-lite-2.59.10.jar /deps/utils-lite-2.59.10.jar

FROM --platform=$BUILDPLATFORM docker.io/library/eclipse-temurin:21-jdk-noble@sha256:114cabb73033ca4ce7ceec3deb62396bc1b716282bae051ed3c1d82e38fcab2d AS build
ARG OPENAI
COPY --from=deps-4 /deps /deps-4
COPY --from=deps-1 /deps /deps-1
WORKDIR /build
COPY src ./src
# Modes are set here and the jars copied without --chmod, which can give the directories COPY creates (/app, /deps) the
# jars' mode, so that no JVM can open them (GitHub's Ubuntu 26.04 runners).
RUN mkdir -p classes && javac --release 17 -cp "/deps-${OPENAI}/*" -d classes $(find src -name '*.java') \
 && printf 'Main-Class: fixture.GenAiApp\n' >app.mf \
 && jar --create --file app.jar --manifest app.mf -C classes . \
 && mkdir -p /out/deps && cp /deps-${OPENAI}/*.jar /out/deps/ && cp app.jar /out/ \
 && chmod -R a+rX,go-w /out

FROM java${JAVA}
COPY --from=build /out/app.jar /app/app.jar
COPY --from=build /out/deps /deps
WORKDIR /app
EXPOSE 8000
CMD ["java", "-cp", "/app/app.jar:/deps/*", "fixture.GenAiApp"]
