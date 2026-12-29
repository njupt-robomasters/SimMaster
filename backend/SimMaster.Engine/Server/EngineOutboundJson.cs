using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Services;

namespace SimMaster.Engine.Server;

/// <summary>Apply one LAN projection to direct replies, snapshots, and live broadcasts.
/// Never mutate the shared local DTO or discard the operator's diagnostic output.</summary>
internal static class EngineOutboundJson
{
    private static readonly JsonSerializerOptions Paired = new(EngineJson.Options)
    {
        TypeInfoResolver = new DefaultJsonTypeInfoResolver { Modifiers = { LimitLocalDetails } }
    };

    internal static JsonSerializerOptions For(bool isLocal) => isLocal ? EngineJson.Options : Paired;

    private const string SeeHostLog = "请在引擎主机查看日志";

    private static string PairedError(EngineErrorPayload error) => error.Code switch
    {
        "RENDER_START_FAILED" => RenderChild.PublicError(error.Message),
        "HANDLER_ERROR" => SeeHostLog,
        _ => error.Message
    };

    private static void LimitLocalDetails(JsonTypeInfo info)
    {
        if (info.Kind != JsonTypeInfoKind.Object) return;
        foreach (var field in info.Properties)
        {
            if (field.Name == "systemUserName")
                field.ShouldSerialize = (_, _) => false;
            else if (info.Type == typeof(McuBoardTelemetryDto) && field.Name == "firmwarePath")
                field.Get = value => Path.GetFileName(((McuBoardTelemetryDto)value).FirmwarePath.Replace('\\', '/'));
            else if (info.Type == typeof(EngineErrorPayload) && field.Name == "message")
                field.Get = value => PairedError((EngineErrorPayload)value);
            else if (info.Type == typeof(RenderStatusDto) && field.Name == "error")
                field.Get = value => ((RenderStatusDto)value).Error is { } error ? RenderChild.PublicError(error) : null;
            else if (field.Name == "faultText" && info.Type == typeof(McuBoardTelemetryDto) ||
                     field.Name == "error" && (info.Type == typeof(McuHilPosePayload) || info.Type == typeof(McuHilStatusDto)) ||
                     field.Name == "lastError" && info.Type == typeof(SensorsBridgeStatusDto))
            {
                var get = field.Get!;
                field.Get = value => get(value) is null ? null : SeeHostLog;
            }
        }
    }
}
