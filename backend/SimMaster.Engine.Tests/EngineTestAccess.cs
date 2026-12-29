using System.Net.Http.Json;
using System.Net.WebSockets;
using SimMaster.Engine.Server;

namespace SimMaster.Engine.Tests;

internal static class EngineTestAccess
{
    internal sealed record Session(string Token);

    internal static HttpClient DirectHttp(string baseUrl) => DirectHttp(new Uri(baseUrl));

    internal static HttpClient DirectHttp(Uri baseAddress) =>
        new(new SocketsHttpHandler { UseProxy = false }) { BaseAddress = baseAddress };

    internal static async Task<string> AuthorizeEngineAsync(this HttpClient http)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, "/v1/session");
        request.Headers.Add("X-SimMaster-Client", "1");
        using var response = await http.SendAsync(request);
        response.EnsureSuccessStatusCode();
        var credentials = await response.Content.ReadFromJsonAsync<Session>();
        http.DefaultRequestHeaders.Authorization = new("Bearer", credentials!.Token);
        return credentials.Token;
    }

    internal static async Task ConnectEngineAsync(this ClientWebSocket socket, EngineServer server, CancellationToken ct)
    {
        using var http = DirectHttp(server.BaseHttpUrl);
        var token = await http.AuthorizeEngineAsync();
        socket.Options.SetRequestHeader("Authorization", "Bearer " + token);
        await socket.ConnectAsync(new Uri(server.WebSocketUrl), ct);
    }
}
