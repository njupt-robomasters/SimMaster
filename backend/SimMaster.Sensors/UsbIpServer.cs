using System.Net;
using System.Net.Sockets;
using System.Text;
using SimMaster.Mcu;
using static System.Buffers.Binary.BinaryPrimitives;

namespace SimMaster.Sensors;

/// <summary>One USB/IP 1.1.1 export per device. Each import exclusively owns its device until TCP disconnect.</summary>
public sealed class UsbIpServer : IDisposable, IAsyncDisposable
{
    public const int PreferredPort = 3241;
    private readonly TcpListener listener;
    private readonly Action<string>? log;
    private readonly CancellationTokenSource stop = new();
    private readonly object gate = new();
    private readonly HashSet<Task> connections = [];
    private readonly Task accepting;
    private UsbDevice? camera;
    private SerialDevice? serial;
    private IReadOnlyList<CdcChannel> channels = [];
    public int Port { get; }
    public bool CameraAttached => camera?.Attached == true;
    public bool SerialAttached => serial?.Attached == true;
    public event Action<UsbIpServer, string>? ImportDisconnected;
    public IReadOnlyList<SerialActivity> SerialActivity => serial?.Activity ?? [];
    internal UvcIdentity? ActiveUvcIdentity { get { lock (gate) return (camera as UvcDevice)?.Identity; } }
    internal U3vIdentity? ActiveU3vIdentity { get { lock (gate) return (camera as U3vDevice)?.Identity; } }
    internal SerialIdentity? ActiveSerialIdentity { get { lock (gate) return serial?.Identity; } }
    internal SerialDevice? ActiveSerialDevice { get { lock (gate) return serial; } }

    public UsbIpServer(IPAddress address, int port = PreferredPort, Action<string>? log = null)
    {
        TcpListener Open(int candidate)
        {
            var socket = new TcpListener(address, candidate);
            try
            {
                socket.Start(8);
                return socket;
            }
            catch
            {
                socket.Stop();
                throw;
            }
        }

        this.log = log;
        listener = port == PreferredPort ? BindPreferred(Open) : Open(port);
        Port = ((IPEndPoint)listener.LocalEndpoint).Port;
        accepting = AcceptAsync(stop.Token);
    }

    // Bind each candidate directly. A separate availability probe races other exporters.
    internal static TcpListener BindPreferred(Func<int, TcpListener> open)
    {
        for (int port = PreferredPort; port <= 3259; port++)
        {
            try { return open(port); }
            catch (SocketException ex) when (ex.SocketErrorCode is SocketError.AddressAlreadyInUse or SocketError.AccessDenied) { }
        }
        return open(0);
    }

    public void SetSerial(IReadOnlyList<CdcChannel> ports, SerialIdentity? identity = null)
    {
        var resolved = (identity ?? SerialIdentity.Default).Normalize();
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(stop.IsCancellationRequested, this);
            if (channels.SequenceEqual(ports) && (ports.Count == 0 || serial?.Identity == resolved)) return;
            var replacement = ports.Count == 0 ? null : new SerialDevice(ports, resolved);
            serial?.Remove();
            channels = ports.ToArray();
            serial = replacement;
        }
    }

    public void SetCamera(CameraStream? stream, CameraProtocol protocol,
        UvcIdentity? uvcIdentity = null, U3vIdentity? u3vIdentity = null) => SetCamera(stream == null ? null :
        protocol == CameraProtocol.Usb3Vision ? new U3vDevice(stream, u3vIdentity) : new UvcDevice(stream, uvcIdentity));

    public void SyncUvcDefaultSize(int width, int height, int fps)
    {
        lock (gate)
        {
            if (camera is UvcDevice uvc) uvc.SyncDefaultSize(width, height, fps);
        }
    }

    public static bool IsStandardUvcPreset(int width, int height) => UvcDevice.IsStandardPreset(width, height);

    internal void SetCamera(UsbDevice? next)
    {
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(stop.IsCancellationRequested, this);
            if (camera == next) return;
            camera?.Remove();
            camera = next;
        }
    }

    /// <summary>
    /// Connects outbound to a reverse-listening attach helper (e.g. inside WSL2),
    /// bypassing Windows Public Firewall inbound blocks on vEthernet (WSL) without any proxy overhead.
    /// </summary>
    public async Task ConnectReverseAsync(IPAddress address, int port, CancellationToken ct)
    {
        var client = new TcpClient(AddressFamily.InterNetwork);
        try
        {
            await client.ConnectAsync(address, port, ct).ConfigureAwait(false);
        }
        catch
        {
            client.Dispose();
            throw;
        }
        lock (gate)
        {
            if (connections.Count >= 12 || stop.IsCancellationRequested)
            {
                client.Dispose();
                return;
            }
            var task = ServeAsync(client, stop.Token);
            connections.Add(task);
            _ = task.ContinueWith(completed => { lock (gate) connections.Remove(completed); }, TaskScheduler.Default);
        }
    }

    private async Task AcceptAsync(CancellationToken ct)
    {
        try
        {
            while (!ct.IsCancellationRequested)
            {
                var client = await listener.AcceptTcpClientAsync(ct).ConfigureAwait(false);
                lock (gate)
                {
                    if (connections.Count >= 12 || ct.IsCancellationRequested) { client.Dispose(); continue; }
                    var task = ServeAsync(client, ct);
                    connections.Add(task);
                    _ = task.ContinueWith(completed => { lock (gate) connections.Remove(completed); }, TaskScheduler.Default);
                }
            }
        }
        catch (Exception ex) when (ct.IsCancellationRequested && ex is OperationCanceledException or SocketException or ObjectDisposedException) { }
    }

    private async Task ServeAsync(TcpClient client, CancellationToken ct)
    {
        using var connection = client;
        using var handshake = CancellationTokenSource.CreateLinkedTokenSource(ct);
        handshake.CancelAfter(TimeSpan.FromSeconds(10));
        try
        {
            client.NoDelay = true;
            client.SendBufferSize = 4 * 1024 * 1024;
            client.ReceiveBufferSize = 1024 * 1024;
            var stream = client.GetStream();
            byte[] request = new byte[8];
            await stream.ReadExactlyAsync(request, handshake.Token).ConfigureAwait(false);
            if (ReadUInt16BigEndian(request) != 0x111) return;
            var command = ReadUInt16BigEndian(request.AsSpan(2));
            if (command == 0x8005)
            {
                UsbDevice[] devices;
                lock (gate) devices = new[] { camera, serial }.OfType<UsbDevice>().Where(d => !d.Attached).ToArray();
                byte[] reply = [1, 17, 0, 5, 0, 0, 0, 0, 0, 0, 0, (byte)devices.Length];
                await stream.WriteAsync(reply, handshake.Token).ConfigureAwait(false);
                foreach (var d in devices) await stream.WriteAsync(d.Export(true), handshake.Token).ConfigureAwait(false);
                return;
            }
            if (command != 0x8003) return;
            byte[] bus = new byte[32];
            await stream.ReadExactlyAsync(bus, handshake.Token).ConfigureAwait(false);
            string id = Encoding.ASCII.GetString(bus).TrimEnd('\0');
            UsbDevice? device;
            lock (gate)
            {
                device = camera?.BusId == id ? camera : serial?.BusId == id ? serial : null;
                if (device?.Claim() != true) device = null;
            }
            if (device == null)
            {
                await stream.WriteAsync(new byte[] { 1, 17, 0, 3, 0, 0, 0, 1 }, handshake.Token).ConfigureAwait(false);
                return;
            }
            try
            {
                await stream.WriteAsync(new byte[] { 1, 17, 0, 3, 0, 0, 0, 0 }, handshake.Token).ConfigureAwait(false);
                await stream.WriteAsync(device.Export(false), handshake.Token).ConfigureAwait(false);
                using var session = CancellationTokenSource.CreateLinkedTokenSource(ct, device.Removed);
                await new UsbImport(stream, device, session).RunAsync().ConfigureAwait(false);
            }
            finally
            {
                device.Release();
                if (!ct.IsCancellationRequested && !device.Removed.IsCancellationRequested)
                    ImportDisconnected?.Invoke(this, id);
            }
        }
        catch (EndOfStreamException) { }
        catch (OperationCanceledException) { }
        catch (Exception ex) { log?.Invoke($"USB/IP: {ex.Message}"); }
    }

    private Task? shutdown;

    public void Dispose() => DisposeAsync().AsTask().GetAwaiter().GetResult();

    public ValueTask DisposeAsync()
    {
        lock (gate) return new(shutdown ??= CloseAsync());
    }

    private async Task CloseAsync()
    {
        stop.Cancel();
        listener.Stop();
        await accepting.ConfigureAwait(false);
        Task[] closing;
        lock (gate) closing = connections.ToArray();
        await Task.WhenAll(closing).ConfigureAwait(false);
        stop.Dispose();
    }
}

internal sealed class UsbImport(NetworkStream stream, UsbDevice device, CancellationTokenSource session)
{
    private readonly SemaphoreSlim writer = new(1, 1);
    private readonly Dictionary<int, CancellationTokenSource> pending = [];
    private readonly Task[] tails = Enumerable.Repeat(Task.CompletedTask, 32).ToArray();
    private readonly object gate = new();
    private readonly byte[] readHeader = new byte[48];
    private byte[] writeScratch = new byte[64 * 1024 + 48];
    private long queuedBytes;

    public async Task RunAsync()
    {
        try
        {
            while (!session.IsCancellationRequested)
            {
                var h = readHeader;
                await stream.ReadExactlyAsync(h, session.Token).ConfigureAwait(false);
                int command = ReadInt32BigEndian(h);
                int sequence = ReadInt32BigEndian(h.AsSpan(4));
                if (command == 2)
                {
                    int target = ReadInt32BigEndian(h.AsSpan(20));
                    bool found;
                    lock (gate)
                    {
                        found = pending.TryGetValue(target, out var cancellation);
                        cancellation?.Cancel();
                    }
                    await ReplyAsync(4, sequence, found ? -104 : 0, 0, default).ConfigureAwait(false);
                    continue;
                }
                int direction = ReadInt32BigEndian(h.AsSpan(12));
                int endpoint = ReadInt32BigEndian(h.AsSpan(16));
                int length = ReadInt32BigEndian(h.AsSpan(24));
                if (command != 1 || (uint)direction > 1 || (uint)endpoint > 15 || (uint)length > 16 * 1024 * 1024 ||
                    ReadInt32BigEndian(h.AsSpan(32)) > 0) throw new InvalidDataException("Unsupported USB/IP request");
                lock (gate)
                    if (pending.Count >= 1024 || pending.ContainsKey(sequence) || queuedBytes + length > 128L << 20)
                        throw new InvalidDataException("USB/IP queue limit exceeded");
                byte[] output = direction == 0 ? new byte[length] : [];
                if (output.Length > 0) await stream.ReadExactlyAsync(output, session.Token).ConfigureAwait(false);
                var source = CancellationTokenSource.CreateLinkedTokenSource(session.Token);
                lock (gate)
                {
                    pending.Add(sequence, source);
                    queuedBytes += length;
                }
                int pipe = endpoint == 0 ? 0 : endpoint | (direction << 4);
                tails[pipe] = SubmitAsync(tails[pipe], source, sequence, endpoint | (direction << 7), length,
                    UsbSetup.Parse(h.AsSpan(40)), output);
            }
        }
        finally
        {
            session.Cancel();
            await Task.WhenAll(tails).ConfigureAwait(false);
            writer.Dispose();
        }
    }

    private async Task SubmitAsync(Task previous, CancellationTokenSource source, int sequence, int endpoint,
        int length, UsbSetup setup, byte[] output)
    {
        try
        {
            // One FIFO per endpoint, so a pending bulk read cannot delay control, OUT, or UNLINK.
            await previous.ConfigureAwait(false);
            source.Token.ThrowIfCancellationRequested();
            bool input = (endpoint & 128) != 0;
            ReadOnlyMemory<byte>? result;
            if ((endpoint & 15) == 0)
            {
                var data = device.Control(setup, output);
                result = data == null ? (ReadOnlyMemory<byte>?)null : data.AsMemory(0, Math.Min(data.Length, setup.Length));
            }
            else result = await device.TransferAsync(endpoint, length, output, source.Token).ConfigureAwait(false);
            lock (gate)
            {
                if (source.IsCancellationRequested) return;
                pending.Remove(sequence);
            }
            int actual = result == null ? 0 : input ? Math.Min(length, result.Value.Length) : length;
            await ReplyAsync(3, sequence, result == null ? -32 : 0, actual,
                input && actual != 0 ? result!.Value[..actual] : default).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (source.IsCancellationRequested) { }
        catch { session.Cancel(); throw; }
        finally
        {
            lock (gate)
            {
                pending.Remove(sequence);
                queuedBytes -= length;
                source.Dispose();
            }
        }
    }

    private async Task ReplyAsync(int command, int sequence, int status, int length, ReadOnlyMemory<byte> data)
    {
        await writer.WaitAsync(session.Token).ConfigureAwait(false);
        try
        {
            int totalLength = PackReplyLocked(command, sequence, status, length, data);
            // Single coalesced TCP send avoids splitting 48B USB/IP header + payload into 2 packets under NoDelay=true.
            await stream.WriteAsync(writeScratch.AsMemory(0, totalLength), session.Token).ConfigureAwait(false);
        }
        finally { writer.Release(); }
    }

    private int PackReplyLocked(int command, int sequence, int status, int length, ReadOnlyMemory<byte> data)
    {
        int totalLength = 48 + data.Length;
        if (writeScratch.Length < totalLength)
            writeScratch = GC.AllocateUninitializedArray<byte>(totalLength);

        var headerSpan = writeScratch.AsSpan(0, 48);
        headerSpan.Clear();
        WriteInt32BigEndian(headerSpan, command);
        WriteInt32BigEndian(headerSpan[4..], sequence);
        WriteInt32BigEndian(headerSpan[20..], status);
        WriteInt32BigEndian(headerSpan[24..], length);
        if (!data.IsEmpty)
            data.Span.CopyTo(writeScratch.AsSpan(48, data.Length));
        return totalLength;
    }
}
