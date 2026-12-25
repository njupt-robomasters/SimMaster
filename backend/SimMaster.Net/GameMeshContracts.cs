using System.Net;
using SimMaster.Core;
using ProtoNetEnvelope = SimMaster.Proto.NetEnvelope;

namespace SimMaster.Net;

public enum RoomTransportChannel : byte
{
    UnreliableSequenced = 0,
    StatusSequenced = 1,
    ReliableUnordered = 2,
    ReliableOrdered = 3
}

public enum GameMeshTeam
{
    Red,
    Blue
}

public sealed record RoomTransportPeer(string PeerId, string PlatformKind, string PlatformId, string DisplayName, IPEndPoint? EndPoint)
{
    internal string AccountId { get; init; } = PeerId;
    internal string SessionId { get; init; } = "";
}

public sealed record RoomTransportMessage(string SenderPeerId, RoomTransportChannel Channel, ProtoNetEnvelope Envelope);

public sealed record PublicRoomEntry(
    string RoomCode,
    string RoomName,
    string MapId,
    string VenueId,
    int MemberCount,
    int MaxMembers,
    bool HasPassword,
    string Backend,
    IReadOnlyDictionary<string, string> Tags);

public interface ILobbyDirectory : IAsyncDisposable
{
    event Action<PublicRoomEntry>? RoomDiscovered;
    Task PublishAsync(PublicRoomEntry entry, bool allowNewJoins, bool broadcastInLobby, CancellationToken cancellationToken = default);
    Task WithdrawAsync(string roomCode, CancellationToken cancellationToken = default);
    Task ScanAsync(IReadOnlyDictionary<string, string>? filters = null, CancellationToken cancellationToken = default);
}

public interface IMdnsLobbyDirectory : ILobbyDirectory, IDisposable
{
    event Action<IReadOnlyList<DiscoveredLanRoom>>? RoomsUpdated;
    IReadOnlyList<DiscoveredLanRoom> GetDiscoveredRooms();
    void StartListening(bool lanVisible = false);
    void StopListening();
    void StartBroadcasting(Func<LanBeaconPacket?> packetProvider, bool lanVisible = false);
    void StopBroadcasting();
}

public sealed record PlatformIdentity(string PlatformKind, string PlatformId, string DisplayName);

public interface IPlatformOnlineServices
{
    PlatformIdentity Identity { get; }
    bool IsAvailable { get; }
    event Action<string>? ExternalRoomInviteReceived;
    void SendInvite(string platformId, string roomCode);
}

public interface IVoiceTransport : IAsyncDisposable
{
    event Action<string, ReadOnlyMemory<byte>>? VoicePacketReceived;
    Task StartAsync(string roomCode, GameMeshTeam team, CancellationToken cancellationToken = default);
    void Send(ReadOnlyMemory<byte> encodedVoicePacket);
}

public sealed class LocalPlatformOnlineServices : IPlatformOnlineServices
{
    private readonly PlatformIdentity _identity = new(
        "local",
        Guid.NewGuid().ToString("N"),
        string.IsNullOrWhiteSpace(Environment.UserName) ? "Player" : Environment.UserName);

    public PlatformIdentity Identity => _identity;
    public bool IsAvailable => true;
    public event Action<string>? ExternalRoomInviteReceived;

    public void SendInvite(string platformId, string roomCode)
    {
        _ = platformId;
        _ = roomCode;
    }

    public void AcceptInviteForTesting(string roomCode) => ExternalRoomInviteReceived?.Invoke(roomCode);
}

public sealed class NullVoiceTransport : IVoiceTransport
{
    private Action<string, ReadOnlyMemory<byte>>? _voicePacketReceived;
    public event Action<string, ReadOnlyMemory<byte>>? VoicePacketReceived
    {
        add => _voicePacketReceived += value;
        remove => _voicePacketReceived -= value;
    }

    public Task StartAsync(string roomCode, GameMeshTeam team, CancellationToken cancellationToken = default)
    {
        _ = roomCode;
        _ = team;
        return Task.CompletedTask;
    }

    public void Send(ReadOnlyMemory<byte> encodedVoicePacket) => _ = encodedVoicePacket;

    public void DeliverForTesting(string peerId, ReadOnlyMemory<byte> encodedVoicePacket) => _voicePacketReceived?.Invoke(peerId, encodedVoicePacket);

    public ValueTask DisposeAsync()
    {
        _voicePacketReceived = null;
        return ValueTask.CompletedTask;
    }
}
