using System.Buffers.Binary;
using System.Numerics;
using System.Text.Json;
using SimMaster.Engine.Protocol;
using SimMaster.Sensors;

namespace SimMaster.Engine.Services;

/// <summary>Receive SMIC camera frames and SMLD scans from the current controller.</summary>
public sealed partial class SensorsBridgeCoordinator
{
    public static string ClassifyBinaryFrameRequestType(ReadOnlySpan<byte> span)
    {
        if (span.Length >= 4)
        {
            var magic = BinaryPrimitives.ReadUInt32LittleEndian(span[..4]);
            if (magic == EngineProtocolConstants.SmldMagic) return "binary.smld";
            if (magic == EngineProtocolConstants.SmicMagic) return "binary.smic";
        }
        return "binary.frame";
    }

    public async Task HandleBinaryFrameAsync(
        string clientId,
        string connectionToken,
        ReadOnlyMemory<byte> payload,
        IClientMessenger? messenger,
        CancellationToken ct = default)
    {
        if (_disposed) return;

        if (_lease is not null && !_lease.OwnsControllerConnection(clientId, connectionToken))
        {
            if (messenger is not null)
            {
                var lease = _lease.GetStateForClient(clientId);
                await messenger.SendToClientAsync(
                    clientId,
                    "control.rejected",
                    new ControlRejectedPayload(
                        RequestType: ClassifyBinaryFrameRequestType(payload.Span),
                        Reason: "Client is in read-only follower mode. Send control.takeover to acquire control.",
                        ActiveControllerClientId: lease.ActiveControllerClientId,
                        LeaseEpoch: lease.LeaseEpoch),
                    ct: ct).ConfigureAwait(false);
            }
            return;
        }

        if (TryHandleMid360BinaryFrame(payload.Span, out var isSmldMagic, out var smldErr))
            return;

        if (isSmldMagic)
        {
            if (!_disposed && messenger is not null && !string.IsNullOrWhiteSpace(smldErr))
            {
                await messenger.SendToClientAsync(
                    clientId,
                    "engine.error",
                    new EngineErrorPayload("SMLD_FRAME_ERROR", smldErr, "binary.smld"),
                    ct: ct).ConfigureAwait(false);
            }
            return;
        }

        if (!_cameraBridge.IngestFrame(payload.Span, out _, out var err)
            && !_disposed
            && messenger is not null
            && !string.IsNullOrWhiteSpace(err))
        {
            await messenger.SendToClientAsync(
                clientId,
                "engine.error",
                new EngineErrorPayload("SMIC_FRAME_ERROR", err, "binary.smic"),
                ct: ct).ConfigureAwait(false);
        }
    }

    private bool TryHandleMid360BinaryFrame(ReadOnlySpan<byte> span, out bool isSmldMagic, out string? error)
    {
        error = null;
        isSmldMagic = span.Length >= 4 && BinaryPrimitives.ReadUInt32LittleEndian(span[..4]) == EngineProtocolConstants.SmldMagic;
        if (!isSmldMagic) return false;
        if (_disposed) return true;

        Mid360Feed? feed;
        lock (_stateGate)
        {
            if (_disposed) return true;
            feed = _mid360Feed;
        }
        if (feed is null) return true;
        try
        {
            return feed.TryPublishBinaryFrame(span, out _, out error);
        }
        catch (ObjectDisposedException)
        {
            return true;
        }
    }

    internal void HandleMid360TextEnvelope(IncomingEngineEnvelope envelope)
    {
        var feed = Mid360Feed;
        if (feed is null || _disposed || envelope.Payload.ValueKind != JsonValueKind.Object)
            return;

        var payload = envelope.Payload;
        uint sensorIndex = ReadUInt32Property(payload, "sensorIndex", 0u);
        ulong timestampNs = ReadUInt64Property(
            payload,
            "timestampNs",
            (ulong)DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() * 1_000_000UL);

        try
        {
            if (payload.TryGetProperty("smldBase64", out var b64Prop) && b64Prop.ValueKind == JsonValueKind.String)
            {
                var b64 = b64Prop.GetString();
                if (!string.IsNullOrWhiteSpace(b64))
                {
                    var smldBytes = Convert.FromBase64String(b64);
                    _ = feed.TryPublishBinaryFrame(smldBytes, out _, out _);
                }
            }
            else if (payload.TryGetProperty("points", out var ptsProp) && ptsProp.ValueKind == JsonValueKind.Array)
            {
                var count = ptsProp.GetArrayLength();
                if (count > 0 && count <= Mid360BinaryFrameParser.MaxPointsPerFrame && sensorIndex <= int.MaxValue)
                {
                    var pts = new Mid360Point[count];
                    int idx = 0;
                    foreach (var item in ptsProp.EnumerateArray())
                    {
                        if (TryReadMid360Point(item, out var pt))
                            pts[idx++] = pt;
                    }
                    if (idx > 0)
                    {
                        long tsNs = timestampNs > long.MaxValue ? long.MaxValue : (long)timestampNs;
                        _ = feed.TryPublishScan((int)sensorIndex, tsNs, pts.AsSpan(0, idx));
                    }
                }
            }

            if (payload.TryGetProperty("imu", out var imuProp))
            {
                long tsLong = timestampNs > long.MaxValue ? long.MaxValue : (long)timestampNs;
                if (imuProp.ValueKind == JsonValueKind.Object)
                {
                    PublishImuElement(feed, (int)sensorIndex, tsLong, imuProp);
                }
                else if (imuProp.ValueKind == JsonValueKind.Array)
                {
                    foreach (var sample in imuProp.EnumerateArray())
                    {
                        if (sample.ValueKind == JsonValueKind.Object)
                            PublishImuElement(feed, (int)sensorIndex, tsLong, sample);
                    }
                }
            }
        }
        catch (FormatException) { }
        catch (ObjectDisposedException) { }
    }

    private static void PublishImuElement(Mid360Feed feed, int sensorIndex, long defaultTimestampNs, JsonElement imuEl)
    {
        if (!TryReadVector3Property(imuEl, "angularVelocity", out var angVel))
            angVel = Vector3.Zero;
        if (!TryReadVector3Property(imuEl, "specificForce", out var specForce))
            specForce = new Vector3(0f, 0f, 9.81f);
        long tsNs = defaultTimestampNs;
        if (imuEl.TryGetProperty("timestampNs", out var tsEl))
        {
            if (tsEl.TryGetInt64(out var parsed)) tsNs = parsed;
            else if (tsEl.TryGetDouble(out var parsedD) && double.IsFinite(parsedD) && parsedD >= 0)
                tsNs = (long)Math.Min(parsedD, long.MaxValue);
        }
        _ = feed.TryPublishImu(sensorIndex, tsNs, angVel, specForce);
    }

    private static bool TryReadMid360Point(JsonElement el, out Mid360Point pt)
    {
        pt = default;
        if (el.ValueKind == JsonValueKind.Object)
        {
            float x = ReadSingleProperty(el, "x", 0f);
            float y = ReadSingleProperty(el, "y", 0f);
            float z = ReadSingleProperty(el, "z", 0f);
            byte refl = (byte)Math.Clamp(ReadInt32Property(el, "reflectivity", (x == 0f && y == 0f && z == 0f) ? 0 : 100), 0, 255);
            byte tag = (byte)Math.Clamp(ReadInt32Property(el, "tag", 0), 0, 255);
            pt = new Mid360Point(x, y, z, refl, tag);
            return true;
        }
        if (el.ValueKind == JsonValueKind.Array && el.GetArrayLength() >= 3)
        {
            float x = el[0].TryGetSingle(out var vx) ? vx : 0f;
            float y = el[1].TryGetSingle(out var vy) ? vy : 0f;
            float z = el[2].TryGetSingle(out var vz) ? vz : 0f;
            byte refl = el.GetArrayLength() >= 4 && el[3].TryGetInt32(out var vr)
                ? (byte)Math.Clamp(vr, 0, 255)
                : (byte)((x == 0f && y == 0f && z == 0f) ? 0 : 100);
            byte tag = el.GetArrayLength() >= 5 && el[4].TryGetInt32(out var vt)
                ? (byte)Math.Clamp(vt, 0, 255)
                : (byte)0;
            pt = new Mid360Point(x, y, z, refl, tag);
            return true;
        }
        return false;
    }

    private static bool TryReadVector3Property(JsonElement obj, string propName, out Vector3 value)
    {
        value = Vector3.Zero;
        if (!obj.TryGetProperty(propName, out var el) || el.ValueKind != JsonValueKind.Object)
            return false;
        value = new Vector3(
            ReadSingleProperty(el, "x", 0f),
            ReadSingleProperty(el, "y", 0f),
            ReadSingleProperty(el, "z", 0f));
        return true;
    }

    private static float ReadSingleProperty(JsonElement obj, string name, float fallback) =>
        obj.TryGetProperty(name, out var el) && el.TryGetSingle(out var v) && float.IsFinite(v) ? v : fallback;

    private static int ReadInt32Property(JsonElement obj, string name, int fallback) =>
        obj.TryGetProperty(name, out var el) && el.TryGetInt32(out var v) ? v : fallback;

    private static uint ReadUInt32Property(JsonElement obj, string name, uint fallback) =>
        obj.TryGetProperty(name, out var el) && el.TryGetUInt32(out var v) ? v : fallback;

    private static ulong ReadUInt64Property(JsonElement obj, string name, ulong fallback)
    {
        if (!obj.TryGetProperty(name, out var el)) return fallback;
        if (el.TryGetUInt64(out var u)) return u;
        if (el.TryGetInt64(out var i) && i >= 0) return (ulong)i;
        if (el.TryGetDouble(out var d) && double.IsFinite(d) && d >= 0) return (ulong)Math.Min(d, ulong.MaxValue);
        return fallback;
    }
}
