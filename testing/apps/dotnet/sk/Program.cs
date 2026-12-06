// SPDX-License-Identifier: Apache-2.0

// A support assistant on ASP.NET Core that calls a model through Semantic Kernel's OpenAI connector, with no tracing of its
// own:
//   GET  /healthz   ready
//   POST /sk        a chat completion through the kernel's IChatCompletionService
// The model is the OpenAI-compatible stub at STUB_URL. Nothing here calls an OpenTelemetry API.
using Microsoft.SemanticKernel;
using Microsoft.SemanticKernel.ChatCompletion;

var stub = Environment.GetEnvironmentVariable("STUB_URL") ?? "http://localhost:8080";
var port = Environment.GetEnvironmentVariable("PORT") ?? "8000";
const string Question = "Where is my order?";

Kernel NewKernel() => Kernel.CreateBuilder()
    .AddOpenAIChatCompletion("gpt-4o-mini", new Uri($"{stub}/v1"), "stub-key")
    .Build();

var app = WebApplication.CreateBuilder(args).Build();
app.MapGet("/healthz", () => "ok");
app.MapPost("/sk", async () =>
{
    var answer = await NewKernel().GetRequiredService<IChatCompletionService>().GetChatMessageContentAsync(Question);
    return answer.Content;
});
app.Run($"http://0.0.0.0:{port}");
