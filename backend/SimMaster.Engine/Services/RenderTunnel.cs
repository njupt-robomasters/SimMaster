using System.Buffers;
using System.Buffers.Binary;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;

namespace SimMaster.Engine.Services;

/// <summary>
/// A single-use lease binds the WS upgrade to one specific renderer, including
/// while another canvas is warming. The tunnel retains only frame boundaries.
/// </summary>
public sealed class RenderTunnel
{
    private const int InputLimit = 1024 * 1024;
    private const int OutputLimit = 3840 * 2160 * 4 + 32;
    private readonly byte[] _ticket = Encoding.ASCII.GetBytes(Convert.ToHexString(RandomNumberGenerator.GetBytes(32)));
    private readonly RenderChild _child;
    private readonly ControllerGrant _owner;
    private readonly CancellationTokenSource _lifetime = new();
    private readonly TaskCompletionSource _attached = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly TaskCompletionSource _stop = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private int _claimed;
    private Task? _completion;
    internal bool Revoked => _owner.Revoked.IsCancellationRequested;
    internal bool IsAvailable => !Revoked && !_stop.Task.IsCompleted && !_child.Exit.IsCompleted;
    internal Task Stopping { get; }
    internal bool Claimed => Volatile.Read(ref _claimed) != 0;
    internal int Width { get; }
    internal int Height { get; }
    internal string Ticket => Encoding.ASCII.GetString(_ticket);

    internal RenderTunnel(RenderChild child, ControllerGrant owner, int width, int height)
    {
        _child = child;
        Stopping = Task.WhenAny(_stop.Task, child.Exit);
        _owner = owner;
        Width = width;
        Height = height;
    }

    internal bool Claim(string ticket) =>
        ticket.Length == _ticket.Length && IsAvailable &&
        CryptographicOperations.FixedTimeEquals(_ticket, Encoding.ASCII.GetBytes(ticket)) &&
        Interlocked.CompareExchange(ref _claimed, 1, 0) == 0 && IsAvailable;

    internal void Start(Action<RenderTunnel, string?> ended) => _completion = ObserveAsync(ended);

    internal Task StopAsync()
    {
        _stop.TrySetResult();
        return _completion ?? Task.CompletedTask;
    }

    private async Task ObserveAsync(Action<RenderTunnel, string?> ended)
    {
        string? error = null;
        try
        {
            using var revoked = _owner.Revoked.Register(() => _stop.TrySetResult());
            var first = await Task.WhenAny(_attached.Task, _stop.Task, _child.Exit, Task.Delay(TimeSpan.FromSeconds(20)))
                .ConfigureAwait(false);
            if (first == _attached.Task)
            {
                // A failing renderer may send its final session.error just before exiting.
                // Let the byte pump drain buffered output before interrupting the socket.
                if (await Task.WhenAny(_stop.Task, _child.Exit).ConfigureAwait(false) == _child.Exit)
                    await Task.WhenAny(_stop.Task, Task.Delay(TimeSpan.FromSeconds(1))).ConfigureAwait(false);
            }
            _stop.TrySetResult();
            await _lifetime.CancelAsync().ConfigureAwait(false);
            error = await _child.CloseAsync().ConfigureAwait(false);
        }
        catch (Exception ex) { error = ex.Message; }
        finally
        {
            _stop.TrySetResult();
            ended(this, error);
            _lifetime.Dispose();
        }
    }

    public async Task TunnelAsync(WebSocket socket, CancellationToken ct)
    {
        if (!Claimed || !IsAvailable || !_attached.TrySetResult())
        {
            await socket.CloseOutputAsync(WebSocketCloseStatus.PolicyViolation, "Expired render ticket", ct).ConfigureAwait(false);
            return;
        }
        var close = WebSocketCloseStatus.NormalClosure;
        try
        {
            using var scope = CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token, ct, _owner.Revoked);
            var stream = _child.Stream;
            var forward = ForwardAsync(socket, stream, scope.Token);
            var backward = ReturnAsync(stream, socket, scope.Token);
            await Task.WhenAny(forward, backward).ConfigureAwait(false);
            await scope.CancelAsync().ConfigureAwait(false);
            await Task.WhenAll(forward, backward).ConfigureAwait(false);
        }
        catch (InvalidDataException) { close = WebSocketCloseStatus.InvalidPayloadData; }
        catch (Exception e) when (e is OperationCanceledException or IOException or WebSocketException or ObjectDisposedException)
        {
            // Either endpoint can disappear first on refresh, cache clear or GPU failure.
        }
        finally
        {
            // WS allows only one writer. Do not race a pending binary frame with a close.
            var stopped = StopAsync();
            if (socket.State is WebSocketState.CloseReceived or WebSocketState.Open)
            {
                using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(1));
                try { await socket.CloseOutputAsync(close, null, deadline.Token).ConfigureAwait(false); }
                catch (Exception e) when (e is OperationCanceledException or IOException or WebSocketException or ObjectDisposedException)
                { /* Peer disconnected after sending its close. */ }
            }
            await stopped.ConfigureAwait(false);
        }
    }

    internal static async Task ForwardAsync(WebSocket socket, Stream stream, CancellationToken ct)
    {
        var buffer = ArrayPool<byte>.Shared.Rent(InputLimit + 5);
        try
        {
            while (true)
            {
                int bytes = 0;
                ValueWebSocketReceiveResult part;
                do
                {
                    part = await socket.ReceiveAsync(buffer.AsMemory(4 + bytes, InputLimit + 1 - bytes), ct).ConfigureAwait(false);
                    if (part.MessageType == WebSocketMessageType.Close) return;
                    bytes += part.Count;
                    if (bytes > InputLimit) throw new InvalidDataException("Render message exceeds 1 MiB");
                } while (!part.EndOfMessage);
                if (bytes == 0) throw new InvalidDataException("Empty render message");
                var tag = (uint)bytes | (part.MessageType == WebSocketMessageType.Binary ? 0x80000000u : 0u);
                BinaryPrimitives.WriteUInt32LittleEndian(buffer, tag);
                await stream.WriteAsync(buffer.AsMemory(0, bytes + 4), ct).ConfigureAwait(false);
            }
        }
        finally { ArrayPool<byte>.Shared.Return(buffer); }
    }

    internal static async Task ReturnAsync(Stream stream, WebSocket socket, CancellationToken ct)
    {
        const int chunk = 64 * 1024;
        var buffer = ArrayPool<byte>.Shared.Rent(chunk);
        try
        {
            while (true)
            {
                await stream.ReadExactlyAsync(buffer.AsMemory(0, 4), ct).ConfigureAwait(false);
                var tag = BinaryPrimitives.ReadUInt32LittleEndian(buffer);
                var type = (tag & 0x80000000u) != 0 ? WebSocketMessageType.Binary : WebSocketMessageType.Text;
                int remaining = (int)(tag & 0x7fffffffu);
                if (remaining is 0 or > OutputLimit) throw new InvalidDataException("Invalid render packet size");
                while (remaining > 0)
                {
                    var payload = buffer.AsMemory(0, Math.Min(remaining, chunk));
                    await stream.ReadExactlyAsync(payload, ct).ConfigureAwait(false);
                    remaining -= payload.Length;
                    await socket.SendAsync(payload, type, remaining == 0, ct).ConfigureAwait(false);
                }
            }
        }
        finally { ArrayPool<byte>.Shared.Return(buffer); }
    }
}
