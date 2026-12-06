// SPDX-License-Identifier: Apache-2.0

// A support assistant on ASP.NET Core that calls a model through Azure OpenAI (Azure.AI.OpenAI), which records its own spans
// through the OpenAI .NET library it is built on, with no tracing of its own:
//   GET  /healthz   ready
//   POST /azure     a chat completion on the deployment "support-gpt4o"
// The model is the OpenAI-compatible stub at STUB_URL, which answers Azure OpenAI's path for any deployment.
using System.ClientModel;
using Azure.AI.OpenAI;
using OpenAI.Chat;

var stub = Environment.GetEnvironmentVariable("STUB_URL") ?? "http://localhost:8080";
var port = Environment.GetEnvironmentVariable("PORT") ?? "8000";
const string Question = "Where is my order?";

var app = WebApplication.CreateBuilder(args).Build();
app.MapGet("/healthz", () => "ok");
app.MapPost("/azure", async () =>
{
    var client = new AzureOpenAIClient(new Uri(stub), new ApiKeyCredential("stub-key"));
    ChatCompletion completion = await client.GetChatClient("support-gpt4o").CompleteChatAsync(new UserChatMessage(Question));
    return completion.Content[0].Text;
});
app.Run($"http://0.0.0.0:{port}");
