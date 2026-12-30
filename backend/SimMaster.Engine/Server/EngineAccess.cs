using System.Net;
using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.Http;

namespace SimMaster.Engine.Server;

/// <summary>One private credential per process. A LAN credential never grants local management access.</summary>
internal sealed class EngineAccess(EngineCliOptions options)
{
    private const string OfficialPagesDomain = "simmaster.pages.dev";
    private readonly string _session = options.SessionToken ?? NewToken();

    internal string LocalToken => _session;
    internal static string NewToken() => Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
    internal static bool Matches(string expected, string? candidate) =>
        candidate is not null && candidate.Length == expected.Length &&
        CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(expected), Encoding.UTF8.GetBytes(candidate));

    private static bool IsOfficialOrigin(Uri uri) =>
        string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase)
        && uri.IsDefaultPort
        && (string.Equals(uri.Host, OfficialPagesDomain, StringComparison.OrdinalIgnoreCase)
            || (uri.Host.EndsWith("." + OfficialPagesDomain, StringComparison.OrdinalIgnoreCase)
                && uri.Host.Length > OfficialPagesDomain.Length + 1
                && !uri.Host.StartsWith('.')
                && !uri.Host.Contains("..", StringComparison.Ordinal)));

    private bool AcceptOrigin(string origin)
    {
        if (origin is "null" or "file://") return options.Embedded; // packaged file:// renderer still requires its IPC credential
        if (!Uri.TryCreate(origin, UriKind.Absolute, out var uri) || uri.Scheme is not ("http" or "https")
            || !string.IsNullOrEmpty(uri.UserInfo)
            || !string.Equals(origin, uri.GetLeftPart(UriPartial.Authority), StringComparison.OrdinalIgnoreCase)) return false;
        return uri.Host is "127.0.0.1" or "localhost" or "[::1]" || IsOfficialOrigin(uri)
            || options.AllowedOrigins.Contains(origin, StringComparer.OrdinalIgnoreCase);
    }

    internal bool AllowRequest(HttpContext ctx)
    {
        var request = ctx.Request;
        var host = request.Host.Host;
        if (host != "localhost" && host != ctx.Connection.LocalIpAddress?.ToString()) return false;
        var headers = ctx.Response.Headers;
        headers.CacheControl = "no-store";
        headers["X-Content-Type-Options"] = "nosniff";
        if (!request.Headers.TryGetValue("Origin", out var origin)) return true;
        if (origin.Count != 1 || !AcceptOrigin(origin.ToString())) return false;
        headers.Vary = "Origin";
        headers["Access-Control-Allow-Origin"] = origin;
        headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, OPTIONS";
        headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type, X-SimMaster-Client";
        headers["Access-Control-Allow-Private-Network"] = "true";
        headers["Access-Control-Max-Age"] = "600";
        return true;
    }

    internal static bool HasBearer(HttpContext ctx, string expected) =>
        Matches("Bearer " + expected, ctx.Request.Headers.Authorization.ToString());

    // Browsers cannot set Authorization on a WebSocket. Do not include credentials in URLs or echo the token.
    internal static bool HasProtocolToken(HttpContext ctx, string expected) =>
        ctx.WebSockets.WebSocketRequestedProtocols.Contains("simmaster", StringComparer.Ordinal)
        && ctx.WebSockets.WebSocketRequestedProtocols.Any(p => Matches("auth." + expected, p));
}
