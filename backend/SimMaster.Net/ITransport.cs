using System.Net;
using SimMaster.Proto;

namespace SimMaster.Net;

internal interface ITransport : IAsyncDisposable
{
    int LocalPort { get; }
    IReadOnlyList<RoomTransportPeer> Peers { get; }
    event Action<int>? LatencyMeasured;
    event Action<RoomTransportPeer>? PeerConnected;
    event Action<string>? PeerDisconnected;
    event Action<MembershipEndCode>? MembershipEnded;
    event Action<RoomTransportMessage>? MessageReceived;

    Task StartAsHostAsync(string appVersion, string roomCode, int port, bool loopbackOnly, CancellationToken cancellationToken);
    Task ConnectToHostAsync(IPEndPoint endpoint, string appVersion, string roomCode, string displayName,
        bool loopbackOnly, CancellationToken cancellationToken);
    void SendToHost(NetEnvelope envelope);
    bool SendToPeer(string peerId, NetEnvelope envelope);
    bool SendImmediate(string peerId, NetEnvelope envelope);
    bool DisconnectPeer(string peerId, MembershipEndCode code);
}
