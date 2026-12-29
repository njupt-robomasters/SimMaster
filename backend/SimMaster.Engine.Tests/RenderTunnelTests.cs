using System.Buffers.Binary;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using SimMaster.Core;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Services;
using SimMaster.Sensors;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class RenderTunnelTests
{
    internal sealed class SocketPair : IDisposable
    {
        private readonly TcpClient _client, _server;
        internal WebSocket Client { get; }
        internal WebSocket Server { get; }

        private SocketPair(TcpClient client, TcpClient server)
        {
            _client = client;
            _server = server;
            Client = WebSocket.CreateFromStream(client.GetStream(), false, null, Timeout.InfiniteTimeSpan);
            Server = WebSocket.CreateFromStream(server.GetStream(), true, null, Timeout.InfiniteTimeSpan);
        }

        internal static async Task<SocketPair> Open(CancellationToken ct)
        {
            using var listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start(1);
            var client = new TcpClient();
            await client.ConnectAsync((IPEndPoint)listener.LocalEndpoint, ct);
            return new SocketPair(client, await listener.AcceptTcpClientAsync(ct));
        }

        internal async Task<byte[]> Read(WebSocketMessageType type, CancellationToken ct)
        {
            using var data = new MemoryStream();
            var piece = new byte[32749]; // deliberately split writes on unaligned boundaries
            ValueWebSocketReceiveResult part;
            do
            {
                part = await Client.ReceiveAsync(piece.AsMemory(), ct);
                Assert.Equal(type, part.MessageType);
                data.Write(piece, 0, part.Count);
            } while (!part.EndOfMessage);
            return data.ToArray();
        }

        public void Dispose()
        {
            Client.Dispose();
            Server.Dispose();
            _client.Dispose();
            _server.Dispose();
        }
    }

    [Theory]
    [InlineData("frame")]
    [InlineData("quality")]
    [InlineData("venueId")]
    public void ConfigureAcceptsOnlyLaunchFields(string obsolete)
    {
        const string payload = """{"enabled":true,"width":800,"height":450,"adapterId":"auto","arenaId":"lab_flat"}""";
        var request = JsonSerializer.Deserialize<EngineRenderConfigurePayload>(payload, EngineJson.Options);
        Assert.Equal(new EngineRenderConfigurePayload(true, 800, 450, "auto", "lab_flat"), request);
        var invalid = payload[..^1] + ",\"" + obsolete + "\":{}}";
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<EngineRenderConfigurePayload>(invalid, EngineJson.Options));
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<EngineRenderConfigurePayload>("{}", EngineJson.Options));
        Assert.DoesNotContain("ticket", JsonSerializer.Serialize(new RenderStatusDto(true, false, 0, 0), EngineJson.Options));
    }

    [Fact]
    public async Task FragmentedControlAndBinaryMessagesArriveUnmodifiedInOrder()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = timeout.Token;
        using var pair = await SocketPair.Open(ct);
        using var received = new MemoryStream();
        var pump = RenderTunnel.ForwardAsync(pair.Server, received, ct);
        var text = Encoding.UTF8.GetBytes("图像\nRaw control bytes without JSON normalization");
        var frame = new byte[1 << 20];
        new Random(43).NextBytes(frame);
        await pair.Client.SendAsync(text.AsMemory(0, 1), WebSocketMessageType.Text, false, ct);
        await pair.Client.SendAsync(text.AsMemory(1), WebSocketMessageType.Text, true, ct);
        await pair.Client.SendAsync(frame.AsMemory(0, 131071), WebSocketMessageType.Binary, false, ct);
        await pair.Client.SendAsync(frame.AsMemory(131071), WebSocketMessageType.Binary, false, ct);
        await pair.Client.SendAsync(ReadOnlyMemory<byte>.Empty, WebSocketMessageType.Binary, true, ct);
        await pair.Client.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, ct);
        await pump;
        using var reader = new BinaryReader(received);
        received.Position = 0;
        Assert.Equal(text.Length, reader.ReadInt32());
        Assert.Equal(text, reader.ReadBytes(text.Length));
        Assert.Equal(0x80000000u | (uint)frame.Length, reader.ReadUInt32());
        Assert.True(reader.ReadBytes(frame.Length).AsSpan().SequenceEqual(frame));
        Assert.Equal(received.Length, received.Position);
    }

    [Theory]
    [InlineData(0)]
    [InlineData(1048577)]
    public async Task InvalidClientSizeIsNotForwarded(int size)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = timeout.Token;
        using var pair = await SocketPair.Open(ct);
        using var received = new MemoryStream();
        var pump = RenderTunnel.ForwardAsync(pair.Server, received, ct);
        await pair.Client.SendAsync(new byte[size].AsMemory(), WebSocketMessageType.Binary, true, ct);
        await Assert.ThrowsAsync<InvalidDataException>(() => pump);
        Assert.Equal(0, received.Length);
    }

    [Theory]
    [InlineData(0u)]
    [InlineData(0x80000000u)]
    [InlineData(0xffffffffu)]
    public async Task InvalidChildFrameLengthIsRejectedBeforePayloadRead(uint tag)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        using var pair = await SocketPair.Open(timeout.Token);
        using var input = new MemoryStream(BitConverter.GetBytes(tag));
        await Assert.ThrowsAsync<InvalidDataException>(() => RenderTunnel.ReturnAsync(input, pair.Server, timeout.Token));
    }

    [Fact]
    public async Task FullResolutionSmicRetainsTimestampsAndPixelsThroughWebSocketAndSensors()
    {
        const int w = 1440, h = 1080;
        const long timestamp = 42_000_000_000L;
        var rgba = new byte[w * h * 4];
        for (int i = 3; i < rgba.Length; i += 4) rgba[i] = 255;
        rgba[0] = 210;
        rgba[5] = 180;
        rgba[4 * w + 1] = 160;
        rgba[4 * w + 6] = 230;
        var smic = SmicFrameParser.Encode(SmicCodec.Rgba8, w, h, timestamp, 42, rgba);
        var progress = """{"jsonrpc":"2.0","method":"load.progress","params":{"stage":"first_frame","progress":0.94}}"""u8.ToArray();
        using var childOutput = new MemoryStream();
        using var writer = new BinaryWriter(childOutput);
        writer.Write(progress.Length);
        writer.Write(progress);
        writer.Write(0x80000000u | (uint)smic.Length);
        writer.Write(smic);
        childOutput.Position = 0;

        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var ct = timeout.Token;
        using var pair = await SocketPair.Open(ct);
        var pump = RenderTunnel.ReturnAsync(childOutput, pair.Server, ct);
        Assert.Equal(progress, await pair.Read(WebSocketMessageType.Text, ct));
        var delivered = await pair.Read(WebSocketMessageType.Binary, ct);
        Assert.True(delivered.AsSpan().SequenceEqual(smic));
        await Assert.ThrowsAsync<EndOfStreamException>(() => pump);

        var stream = new CameraStream { Settings = new IndustrialCameraSettings(w, h, 120, 2000, 0) };
        stream.SetStreaming(true);
        var bridge = new IndustrialCameraBridge(stream);
        Assert.True(bridge.IngestFrame(delivered, out _, out var error), error);
        var frame = await stream.ReadAsync(ct);
        try
        {
            Assert.Equal((w, h, timestamp), (frame.Width, frame.Height, frame.TimestampNs));
            Assert.Null(frame.EncodedMjpeg);
            var bayer = CameraPixels.Convert(frame, CameraFormat.BayerRG8);
            Assert.Equal(w * h, bayer.Length);
            Assert.Equal(210, bayer[0]);
            Assert.Equal(180, bayer[1]);
            Assert.Equal(160, bayer[w]);
            Assert.Equal(230, bayer[w + 1]);
            var mjpeg = CameraPixels.Convert(frame, CameraFormat.Mjpeg);
            Assert.True(mjpeg.Length > 1000);
            Assert.Equal(0xffd8, BinaryPrimitives.ReadUInt16BigEndian(mjpeg));
        }
        finally { stream.Return(frame); }
        Assert.Equal(1, bridge.GetStats().DecodedFrames);
    }
}
