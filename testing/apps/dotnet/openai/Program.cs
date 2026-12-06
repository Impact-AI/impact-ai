// SPDX-License-Identifier: Apache-2.0

// A support assistant on ASP.NET Core that calls a model through the OpenAI .NET library, which records its own spans,
// with no tracing of its own:
//   GET  /healthz   ready
//   POST /openai    the OpenAI .NET library's ChatClient
// The model is the OpenAI-compatible stub at STUB_URL. Nothing here calls an OpenTelemetry API.
using System.ClientModel;
using OpenAI;
using OpenAI.Chat;

var stub = Environment.GetEnvironmentVariable("STUB_URL") ?? "http://localhost:8080";
var port = Environment.GetEnvironmentVariable("PORT") ?? "8000";
const string Question = "Where is my order?";

var app = WebApplication.CreateBuilder(args).Build();

app.MapGet("/healthz", () => "ok");
app.MapPost("/openai", async () =>
{
    var client = new ChatClient("gpt-4o-mini", new ApiKeyCredential("stub-key"), new OpenAIClientOptions { Endpoint = new Uri($"{stub}/v1") });
    ChatCompletion completion = await client.CompleteChatAsync(new UserChatMessage(Question));
    return completion.Content[0].Text;
});
app.Run($"http://0.0.0.0:{port}");
