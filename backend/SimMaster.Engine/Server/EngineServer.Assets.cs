using System.Text.Json;
using System.Xml;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using SimMaster.Engine.Services;

namespace SimMaster.Engine.Server;

public sealed partial class EngineServer
{
    private void MapAssets(WebApplication app, string credential, bool local)
    {
        var store = _session.AssetStore;
        app.MapPost("/v1/assets/plan", Task<IResult> (HttpContext ctx) => Handle(ctx, "plan"));
        app.MapPost("/v1/assets/commit", Task<IResult> (HttpContext ctx) => Handle(ctx, "commit"));
        app.MapPut("/v1/assets/blobs/{hash}", (HttpContext ctx, string hash) => Handle(ctx, "put", hash));

        async Task<IResult> Handle(HttpContext ctx, string method, string? hash = null)
        {
            if (!EngineAccess.HasBearer(ctx, credential) || CaptureController(ctx, local) is not { } grant)
                return Results.StatusCode(403);
            bool Authorized() => !grant.Revoked.IsCancellationRequested;
            var ct = ctx.RequestAborted;
            var limit = hash is null ? 1024 * 1024 : AssetBlobStore.MaxArchive;
            if (ctx.Request.ContentLength > limit) return Results.StatusCode(413);
            if (ctx.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } body)
                body.MaxRequestBodySize = limit;
            try
            {
                if (hash != null)
                {
                    await store.PutAsync(hash, ctx.Request.ContentLength, ctx.Request.Body, Authorized, ct);
                    return Results.NoContent();
                }
                if (!ctx.Request.HasJsonContentType()) return Results.StatusCode(415);
                var plan = await ctx.Request.ReadFromJsonAsync<AssetPlan>(ct);
                if (plan == null) return Results.BadRequest();
                if (method == "plan") return Results.Json(await store.PlanAsync(plan, Authorized, ct));
                await _session.CommitAssetsAsync(plan, Authorized, ct);
                return Results.NoContent();
            }
            catch (UnauthorizedAccessException) { return Results.StatusCode(403); }
            catch (BadHttpRequestException error) { return Results.StatusCode(error.StatusCode); }
            catch (Exception error) when (error is InvalidDataException or JsonException or XmlException
                or FormatException or ArgumentException or NotSupportedException)
            {
                return Results.BadRequest(new { code = "INVALID_ASSET" });
            }
            catch (IOException)
            {
                return Results.Conflict(new { code = "ASSET_STORAGE" });
            }
        }
    }
}
