using System.Collections.Concurrent;
using SimMaster.Core;

namespace SimMaster.Net;

/// <summary>
/// mDNS/DNS-SD LAN directory adapter. Tests can inject an in-memory directory without opening sockets.
/// </summary>
public sealed class MdnsLobbyDirectory : IMdnsLobbyDirectory, IDisposable
{
    private readonly LanDiscoveryService _discovery;
    private PublicRoomEntry? _publishedEntry;
    private bool _disposed;

    public event Action<PublicRoomEntry>? RoomDiscovered;
    public event Action<IReadOnlyList<DiscoveredLanRoom>>? RoomsUpdated;

    public MdnsLobbyDirectory(RollingLogger logger, LanDiscoveryService? transport = null)
    {
        _discovery = transport ?? new LanDiscoveryService(logger,
            LanRoomHost.ForceLoopbackForTests ? 0 : LanDiscoveryService.DefaultDiscoveryPort);
        _discovery.RoomsUpdated += OnRoomsUpdated;
    }

    public IReadOnlyList<DiscoveredLanRoom> GetDiscoveredRooms() => _discovery.GetDiscoveredRooms();
    public void StartListening(bool lanVisible = false) => _discovery.StartListening(lanVisible);
    public void StopListening() => _discovery.StopListening();

    public void StartBroadcasting(Func<LanBeaconPacket?> packetProvider, bool lanVisible = false) =>
        _discovery.StartBroadcasting(packetProvider, lanVisible);

    public void StopBroadcasting() => _discovery.StopBroadcasting();

    public Task PublishAsync(PublicRoomEntry entry, bool allowNewJoins, bool broadcastInLobby, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        _publishedEntry = entry;
        if (!allowNewJoins || !broadcastInLobby)
        {
            _discovery.StopBroadcasting();
            return Task.CompletedTask;
        }

        var map = Enum.TryParse<ArenaMapId>(entry.MapId, true, out var parsedMap) ? parsedMap : ArenaMapId.Arena7v7;
        var format = ArenaMapMetadata.GetLockedFormat(map);
        var packet = new LanBeaconPacket(
            MdnsCodec.BeaconMagic,
            RoomId: entry.RoomCode,
            RoomName: entry.RoomName,
            Port: 7777,
            MapId: map,
            Format: format,
            MemberCount: entry.MemberCount,
            HostPid: Environment.ProcessId,
            SentUnixMs: DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            HasPassword: entry.HasPassword,
            RoomCode: string.Empty,
            AllowNewJoins: true,
            BroadcastInLobby: true,
            Tags: entry.Tags.Keys.ToArray());
        _discovery.StartBroadcasting(() => packet, lanVisible: true);
        return Task.CompletedTask;
    }

    public Task WithdrawAsync(string roomCode, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (_publishedEntry is null || string.Equals(_publishedEntry.RoomCode, roomCode, StringComparison.Ordinal))
        {
            _publishedEntry = null;
            _discovery.StopBroadcasting();
        }
        return Task.CompletedTask;
    }

    public Task ScanAsync(IReadOnlyDictionary<string, string>? filters = null, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        _ = filters;
        _discovery.StartListening(lanVisible: true);
        return Task.CompletedTask;
    }

    public ValueTask DisposeAsync()
    {
        Dispose();
        return ValueTask.CompletedTask;
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _discovery.RoomsUpdated -= OnRoomsUpdated;
        _discovery.Dispose();
    }

    private void OnRoomsUpdated(IReadOnlyList<DiscoveredLanRoom> rooms)
    {
        RoomsUpdated?.Invoke(rooms);
        foreach (var room in rooms.Where(room => room.AllowNewJoins && room.BroadcastInLobby))
        {
            var entry = new PublicRoomEntry(
                room.RoomCode,
                room.RoomName,
                room.MapId.ToString(),
                "default_studio",
                room.MemberCount,
                room.MapId == ArenaMapId.Arena1v1 ? 2 : 8,
                room.HasPassword,
                "mDNS",
                (room.Tags ?? Array.Empty<string>()).ToDictionary(tag => tag, _ => "true", StringComparer.OrdinalIgnoreCase));
            RoomDiscovered?.Invoke(entry);
        }
    }
}

/// <summary>Socket-free directory used by protocol and room-policy tests.</summary>
public sealed class MemoryLobbyDirectory : ILobbyDirectory
{
    private static readonly ConcurrentDictionary<string, PublicRoomEntry> Rooms = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, byte> _publishedCodes = new(StringComparer.Ordinal);
    public event Action<PublicRoomEntry>? RoomDiscovered;

    public Task PublishAsync(PublicRoomEntry entry, bool allowNewJoins, bool broadcastInLobby, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (allowNewJoins && broadcastInLobby && RoomCode.IsValid(entry.RoomCode))
        {
            Rooms[entry.RoomCode] = entry;
            _publishedCodes[entry.RoomCode] = 0;
        }
        else
        {
            Rooms.TryRemove(entry.RoomCode, out _);
            _publishedCodes.TryRemove(entry.RoomCode, out _);
        }
        return Task.CompletedTask;
    }

    public Task WithdrawAsync(string roomCode, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        Rooms.TryRemove(roomCode, out _);
        _publishedCodes.TryRemove(roomCode, out _);
        return Task.CompletedTask;
    }

    public Task ScanAsync(IReadOnlyDictionary<string, string>? filters = null, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        foreach (var entry in Rooms.Values)
        {
            if (filters is not null && filters.Any(filter => !entry.Tags.TryGetValue(filter.Key, out var value)
                || !string.Equals(value, filter.Value, StringComparison.OrdinalIgnoreCase)))
                continue;
            RoomDiscovered?.Invoke(entry);
        }
        return Task.CompletedTask;
    }

    public ValueTask DisposeAsync()
    {
        foreach (var roomCode in _publishedCodes.Keys)
            Rooms.TryRemove(roomCode, out _);
        _publishedCodes.Clear();
        RoomDiscovered = null;
        return ValueTask.CompletedTask;
    }
}
