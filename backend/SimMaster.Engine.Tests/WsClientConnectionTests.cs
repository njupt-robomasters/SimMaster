using System.Net.WebSockets;
using SimMaster.Engine.Server;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class WsClientConnectionTests
{
    private sealed class SlowTransport : MemoryStream
    {
        public readonly TaskCompletionSource Entered = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public readonly TaskCompletionSource Release = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            // A stream write can commit the WebSocket header before blocking.
            // Cancelling here would turn the next header into payload.
            int prefix = Math.Min(2, buffer.Length);
            await base.WriteAsync(buffer[..prefix], cancellationToken);
            Entered.TrySetResult();
            await Release.Task.WaitAsync(cancellationToken);
            await base.WriteAsync(buffer[prefix..], cancellationToken);
        }
    }

    [Fact]
    public async Task StoppingPublisherCompletesInFlightFrameAndDropsQueuedFrameWithoutLosingReply()
    {
        using var transport = new SlowTransport();
        using var socket = WebSocket.CreateFromStream(transport, true, null, Timeout.InfiniteTimeSpan);
        using var publishing = new CancellationTokenSource();
        var connection = new WsClientConnection("test", socket, true);
        using var gate = connection.SendGate;
        var inflight = connection.SendAsync("pose"u8.ToArray(), publishing.Token);
        await transport.Entered.Task.WaitAsync(TimeSpan.FromSeconds(2));
        var queued = connection.SendAsync("late"u8.ToArray(), publishing.Token);
        publishing.Cancel();
        await queued.WaitAsync(TimeSpan.FromSeconds(2));
        transport.Release.SetResult();
        await inflight;
        await connection.SendAsync("stop"u8.ToArray(), CancellationToken.None);
        Assert.Equal(WebSocketState.Open, socket.State);
        byte[] expected = [0x81, 4, .. "pose"u8, 0x81, 4, .. "stop"u8];
        Assert.Equal(expected, transport.ToArray());
    }
}
