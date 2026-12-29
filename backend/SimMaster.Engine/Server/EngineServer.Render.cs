using System.Net.WebSockets;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;

namespace SimMaster.Engine.Server;

public sealed partial class EngineServer
{
    private void MapRender(WebApplication app)
    {
        // Never put the single-use capability in a URL, header echo or broadcast.
        const string protocol = "simmaster-render-v2";
        const string prefix = "ticket.";
        app.MapGet("/render", async (HttpContext ctx) =>
        {
            if (!ctx.WebSockets.IsWebSocketRequest)
            {
                ctx.Response.StatusCode = StatusCodes.Status400BadRequest;
                return;
            }
            var requested = ctx.WebSockets.WebSocketRequestedProtocols;
            if (requested.Count != 2 || requested[0] != protocol ||
                !requested[1].StartsWith(prefix, StringComparison.Ordinal) ||
                _session.Render.AcceptTicket(requested[1][prefix.Length..]) is not { } tunnel)
            {
                ctx.Response.StatusCode = StatusCodes.Status403Forbidden;
                return;
            }
            try
            {
                using var ws = await ctx.WebSockets.AcceptWebSocketAsync(protocol);
                await tunnel.TunnelAsync(ws, ctx.RequestAborted);
            }
            catch (Exception ex) when (ex is WebSocketException or OperationCanceledException or IOException)
            {
                // A tab reload can interrupt either the upgrade or a frame.
            }
            finally { await tunnel.StopAsync(); }
        });
    }
}
