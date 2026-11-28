using System.Text.Json.Nodes;
using OpenReceive.Wallet;

namespace OpenReceive.Tests;

/// <summary>A wallet whose list_transactions is a test delegate; it mints nothing unless told to.</summary>
public sealed class ScriptedWallet : IReceiveNwcClient
{
    private readonly Func<JsonObject, CancellationToken, Task<JsonNode?>> _list;
    private readonly Func<JsonObject, JsonNode?>? _mint;

    public ScriptedWallet(Func<JsonObject, JsonNode?> list, Func<JsonObject, JsonNode?>? mint = null)
        : this((request, _) => Task.FromResult(list(request)), mint)
    {
    }

    public ScriptedWallet(Func<JsonObject, CancellationToken, Task<JsonNode?>> list, Func<JsonObject, JsonNode?>? mint = null)
    {
        _list = list;
        _mint = mint;
    }

    public List<string> Methods { get; } = new() { "make_invoice", "list_transactions" };

    public Task<JsonObject> PreflightAsync(CancellationToken cancellationToken = default) => Task.FromResult(new JsonObject
    {
        ["methods"] = new JsonArray(Methods.Select(m => (JsonNode?)m).ToArray()),
        ["encryption"] = new JsonArray("nip04"),
    });

    public Task<JsonNode?> MakeInvoiceAsync(JsonObject parameters, CancellationToken cancellationToken = default) =>
        _mint is null ? throw new InvalidOperationException("this wallet mints nothing") : Task.FromResult(_mint(parameters));

    public Task<JsonNode?> ListTransactionsAsync(JsonObject parameters, CancellationToken cancellationToken = default) => _list(parameters, cancellationToken);

    public Task SubscribeNotificationsAsync(Func<JsonObject, Task> handler, CancellationToken cancellationToken = default) => Task.CompletedTask;

    public static JsonObject Page(IEnumerable<JsonObject> rows) => new() { ["transactions"] = new JsonArray(rows.Select(r => (JsonNode?)r.DeepClone()).ToArray()) };
}
