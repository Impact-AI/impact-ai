// SPDX-License-Identifier: Apache-2.0

package fixture;

import com.openai.client.OpenAIClient;
import com.openai.client.okhttp.OpenAIOkHttpClient;
import com.openai.models.ChatModel;
import com.openai.models.chat.completions.ChatCompletion;
import com.openai.models.chat.completions.ChatCompletionCreateParams;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.Executors;
import java.util.logging.Logger;
import software.amazon.awssdk.auth.credentials.AwsBasicCredentials;
import software.amazon.awssdk.auth.credentials.StaticCredentialsProvider;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.services.bedrockruntime.BedrockRuntimeClient;
import software.amazon.awssdk.services.bedrockruntime.model.ContentBlock;
import software.amazon.awssdk.services.bedrockruntime.model.ConversationRole;
import software.amazon.awssdk.services.bedrockruntime.model.ConverseResponse;
import software.amazon.awssdk.services.bedrockruntime.model.Message;

/**
 * A Java workload that calls models through the SDKs the agent traces, with no tracing of its own. The JDK's HTTP
 * server; the providers are the mock at $STUB_URL (an OpenAI-compatible API and Bedrock's Converse), never a real one.
 *
 * <pre>
 *   GET  /healthz        200 "ok" (what a probe calls)
 *   POST /chat/openai    a chat completion through the OpenAI Java SDK; returns the answer
 *   POST /chat/bedrock   a Converse call through the AWS SDK for Java 2.x, Bedrock Runtime; returns the answer
 *   POST /log            writes an application log line (java.util.logging) and returns 200
 * </pre>
 */
public final class GenAiApp {
  private static final Logger LOG = Logger.getLogger("fixture.GenAiApp");

  public static void main(String[] args) throws IOException {
    int port = Integer.parseInt(System.getenv().getOrDefault("PORT", "8000"));
    String stub = System.getenv().getOrDefault("STUB_URL", "http://localhost:8080");

    OpenAIClient openai = OpenAIOkHttpClient.builder().baseUrl(stub + "/v1").apiKey("stub-key").build();
    BedrockRuntimeClient bedrock =
        BedrockRuntimeClient.builder()
            .region(Region.US_EAST_1)
            .endpointOverride(URI.create(stub))
            .credentialsProvider(
                StaticCredentialsProvider.create(AwsBasicCredentials.create("AKIDEXAMPLE", "stub-secret")))
            .build();

    HttpServer server = HttpServer.create(new InetSocketAddress(port), 0);
    server.setExecutor(Executors.newFixedThreadPool(4));
    server.createContext("/healthz", exchange -> answer(exchange, 200, "ok"));
    server.createContext(
        "/log",
        exchange -> {
          LOG.warning("an application log line that must stay in the pod");
          answer(exchange, 200, "logged");
        });
    server.createContext(
        "/chat/openai",
        exchange -> {
          try {
            ChatCompletionCreateParams params =
                ChatCompletionCreateParams.builder().model(ChatModel.GPT_4O_MINI).addUserMessage("Where is my order?").build();
            ChatCompletion completion = openai.chat().completions().create(params);
            answer(exchange, 200, completion.choices().get(0).message().content().orElse(""));
          } catch (RuntimeException error) {
            answer(exchange, 502, error.toString());
          }
        });
    server.createContext(
        "/chat/bedrock",
        exchange -> {
          try {
            Message message =
                Message.builder().role(ConversationRole.USER).content(ContentBlock.fromText("Where is my order?")).build();
            ConverseResponse response = bedrock.converse(request -> request.modelId("amazon.nova-lite-v1:0").messages(message));
            answer(exchange, 200, response.output().message().content().get(0).text());
          } catch (RuntimeException error) {
            answer(exchange, 502, error.toString());
          }
        });
    server.start();
    System.out.println("listening on " + port);
  }

  private static void answer(HttpExchange exchange, int status, String text) throws IOException {
    byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
    exchange.sendResponseHeaders(status, bytes.length);
    try (OutputStream out = exchange.getResponseBody()) {
      out.write(bytes);
    }
  }
}
