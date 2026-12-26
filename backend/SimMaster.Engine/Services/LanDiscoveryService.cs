using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text;
using SimMaster.Core;
using SimMaster.Core.Platform;
using L = SimMaster.Core.LocalizationService;

namespace SimMaster.Engine.Services;

public sealed record LanBeaconPacket(
    string Magic,
    string RoomId,
    string RoomName,
    int Port,
    ArenaMapId MapId,
    MatchFormat Format,
    int MemberCount,
    int HostPid,
    long SentUnixMs,
    bool HasPassword = false,
    string RoomCode = "",
    bool AllowNewJoins = true,
    bool BroadcastInLobby = true,
    IReadOnlyList<string>? Tags = null);

public sealed record MdnsServiceAnnouncement(
    string RoomId,
    string RoomName,
    string HostIp,
    int Port,
    ArenaMapId MapId,
    MatchFormat Format,
    int MemberCount,
    int HostPid,
    bool HasPassword,
    uint TtlSeconds,
    string RoomCode = "",
    bool AllowNewJoins = true,
    bool BroadcastInLobby = true,
    IReadOnlyList<string>? Tags = null)
{
    public bool IsGoodbye => TtlSeconds == 0;
}

/// <summary>
/// Zero-dependency RFC 6762 (mDNS) / RFC 6763 (DNS-SD) wire encoder and decoder
/// for "_simmaster._udp.local." on 224.0.0.251:5353.
/// </summary>
internal static class MdnsCodec
{
    public const string ServiceType = "_simmaster._udp.local.";
    public const string MulticastGroupString = "224.0.0.251";
    public static readonly IPAddress MulticastAddress = IPAddress.Parse(MulticastGroupString);
    public const int StandardMdnsPort = 5353;

    private const ushort TypeA = 1;
    private const ushort TypePtr = 12;
    private const ushort TypeTxt = 16;
    private const ushort TypeSrv = 33;
    private const ushort TypeAny = 255;
    private const ushort ClassIn = 1;
    private const ushort ClassInCacheFlush = 0x8001;

    private static readonly string[] VirtualMarkers =
    [
        "vmware", "vmnet", "virtualbox", "vbox", "hyper-v", "vethernet", "wsl", "docker", "br-", "veth",
        "zerotier", "tailscale", "wireguard", "openvpn", "clash", "mihomo", "wintun", "tap", "tun", "npcap",
        "hamachi", "radmin", "bluetooth", "蓝牙", L.Get("mdnsCodec.Bluetooth"), "vpn", "loopback", "pseudo"
    ];

    private static readonly IReadOnlySet<string> EmptyStringSet = new HashSet<string>(StringComparer.Ordinal);
    private static readonly object InterfaceGate = new();
    private static Task<IReadOnlyList<IPAddress>>? _pending;
    private static IReadOnlyList<IPAddress>? _cached;
    private static IReadOnlySet<string>? _cachedVirtualIps;
    private static long _expires;

    internal static bool IsVirtualInterface(string? name, string? description)
    {
        foreach (var marker in VirtualMarkers)
        {
            if (string.IsNullOrWhiteSpace(marker)) continue;
            if ((!string.IsNullOrEmpty(name) && name.Contains(marker, StringComparison.OrdinalIgnoreCase))
                || (!string.IsNullOrEmpty(description) && description.Contains(marker, StringComparison.OrdinalIgnoreCase)))
            {
                return true;
            }
        }
        return false;
    }

    internal static bool IsNonLanIpv4(IPAddress address)
    {
        if (address.AddressFamily != AddressFamily.InterNetwork || IPAddress.IsLoopback(address))
            return true;
        var b = address.GetAddressBytes();
        if (b[0] == 0) return true;
        if (b[0] == 169 && b[1] == 254) return true; // APIPA link-local
        if (b[0] == 198 && (b[1] is 18 or 19)) return true; // RFC 2544 benchmark / Clash fake-IP
        return false;
    }

    internal static bool IsRfc1918Ipv4(IPAddress address)
    {
        if (address.AddressFamily != AddressFamily.InterNetwork)
            return false;
        var b = address.GetAddressBytes();
        if (b[0] == 10) return true;
        if (b[0] == 172 && b[1] is >= 16 and <= 31) return true;
        if (b[0] == 192 && b[1] == 168) return true;
        return false;
    }

    internal static IReadOnlySet<string> VirtualInterfaceIps() => Volatile.Read(ref _cachedVirtualIps) ?? EmptyStringSet;

    private static bool IsValidRoomCode(string? code) =>
        !string.IsNullOrEmpty(code) && code.Length == 6 && code.All(char.IsLetterOrDigit);

    public static byte[] BuildPtrQuery(string serviceType = ServiceType)
    {
        using var ms = new MemoryStream(64);
        WriteU16(ms, 0);
        WriteU16(ms, 0x0000);
        WriteU16(ms, 1);
        WriteU16(ms, 0);
        WriteU16(ms, 0);
        WriteU16(ms, 0);

        WriteDnsName(ms, serviceType);
        WriteU16(ms, TypePtr);
        WriteU16(ms, ClassIn);
        return ms.ToArray();
    }

    public static byte[] BuildServiceResponse(LanBeaconPacket room, IPAddress hostIp, uint ttlSeconds = 120)
    {
        var safeId = SanitizeLabel(room.RoomId, "room");
        var instanceName = $"{safeId}.{ServiceType}";
        var hostTarget = $"simmaster-{safeId}.local.";

        var ipv4 = hostIp.AddressFamily == AddressFamily.InterNetwork
            ? hostIp.GetAddressBytes()
            : IPAddress.Loopback.GetAddressBytes();

        var txtPairs = new[]
        {
            "v=1",
            $"id={room.RoomId}",
            $"name={room.RoomName}",
            $"map={room.MapId}",
            $"fmt={room.Format}",
            $"cnt={room.MemberCount}",
            $"pwd={(room.HasPassword ? "1" : "0")}",
            $"pid={room.HostPid}",
            $"code={(IsValidRoomCode(room.RoomCode) ? room.RoomCode : string.Empty)}",
            $"join={(room.AllowNewJoins ? "1" : "0")}",
            $"visible={(room.BroadcastInLobby ? "1" : "0")}",
            $"tags={SanitizeTxtValue(string.Join(',', (room.Tags ?? Array.Empty<string>()).Take(4)))}"
        };

        using var ms = new MemoryStream(512);
        WriteU16(ms, 0);
        WriteU16(ms, 0x8400);
        WriteU16(ms, 0);
        WriteU16(ms, 4);
        WriteU16(ms, 0);
        WriteU16(ms, 0);

        using (var rdata = new MemoryStream(96))
        {
            WriteDnsName(rdata, instanceName);
            WriteResourceRecord(ms, ServiceType, TypePtr, ClassIn, ttlSeconds, rdata.ToArray());
        }

        using (var rdata = new MemoryStream(96))
        {
            WriteU16(rdata, 0);
            WriteU16(rdata, 0);
            WriteU16(rdata, (ushort)Math.Clamp(room.Port, 1, 65535));
            WriteDnsName(rdata, hostTarget);
            WriteResourceRecord(ms, instanceName, TypeSrv, ClassInCacheFlush, ttlSeconds, rdata.ToArray());
        }

        using (var rdata = new MemoryStream(256))
        {
            foreach (var entry in txtPairs)
            {
                var bytes = Encoding.UTF8.GetBytes(entry);
                var len = Math.Min(bytes.Length, 255);
                rdata.WriteByte((byte)len);
                rdata.Write(bytes, 0, len);
            }
            WriteResourceRecord(ms, instanceName, TypeTxt, ClassInCacheFlush, ttlSeconds, rdata.ToArray());
        }

        WriteResourceRecord(ms, hostTarget, TypeA, ClassInCacheFlush, ttlSeconds, ipv4);
        return ms.ToArray();
    }

    public static bool TryParsePacket(
        ReadOnlySpan<byte> packet,
        string fallbackSenderIp,
        out bool isPtrQueryForService,
        out MdnsServiceAnnouncement? announcement)
    {
        isPtrQueryForService = false;
        announcement = null;
        if (packet.Length < 12) return false;

        var flags = BinaryPrimitives.ReadUInt16BigEndian(packet.Slice(2, 2));
        var isResponse = (flags & 0x8000) != 0;
        var qdCount = BinaryPrimitives.ReadUInt16BigEndian(packet.Slice(4, 2));
        var anCount = BinaryPrimitives.ReadUInt16BigEndian(packet.Slice(6, 2));
        var nsCount = BinaryPrimitives.ReadUInt16BigEndian(packet.Slice(8, 2));
        var arCount = BinaryPrimitives.ReadUInt16BigEndian(packet.Slice(10, 2));

        var offset = 12;
        for (var i = 0; i < qdCount; i++)
        {
            if (!TryReadDnsName(packet, ref offset, out var qName)) return false;
            if (offset + 4 > packet.Length) return false;
            var qType = BinaryPrimitives.ReadUInt16BigEndian(packet.Slice(offset, 2));
            offset += 4;

            if (!isResponse
                && (qType == TypePtr || qType == TypeAny)
                && string.Equals(qName, ServiceType, StringComparison.OrdinalIgnoreCase))
            {
                isPtrQueryForService = true;
            }
        }

        if (!isResponse)
            return isPtrQueryForService;

        var totalRecords = anCount + nsCount + arCount;
        if (totalRecords == 0) return false;

        string? ptrInstance = null;
        uint ptrTtl = 120;
        var srvByInstance = new Dictionary<string, (ushort Port, string Target, uint Ttl)>(StringComparer.OrdinalIgnoreCase);
        var txtByInstance = new Dictionary<string, (Dictionary<string, string> Map, uint Ttl)>(StringComparer.OrdinalIgnoreCase);
        var aByHost = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        for (var i = 0; i < totalRecords; i++)
        {
            if (!TryReadDnsName(packet, ref offset, out var name)) break;
            if (offset + 10 > packet.Length) break;

            var rType = BinaryPrimitives.ReadUInt16BigEndian(packet.Slice(offset, 2));
            var ttl = BinaryPrimitives.ReadUInt32BigEndian(packet.Slice(offset + 4, 4));
            var rdLen = BinaryPrimitives.ReadUInt16BigEndian(packet.Slice(offset + 8, 2));
            offset += 10;
            if (offset + rdLen > packet.Length) break;

            var rdataStart = offset;
            var rdataEnd = offset + rdLen;

            switch (rType)
            {
                case TypePtr:
                    if (string.Equals(name, ServiceType, StringComparison.OrdinalIgnoreCase))
                    {
                        var ptrOff = rdataStart;
                        if (TryReadDnsName(packet, ref ptrOff, out var target))
                        {
                            ptrInstance = target;
                            ptrTtl = ttl;
                        }
                    }
                    break;

                case TypeSrv:
                    if (rdLen >= 6)
                    {
                        var port = BinaryPrimitives.ReadUInt16BigEndian(packet.Slice(rdataStart + 4, 2));
                        var srvOff = rdataStart + 6;
                        if (TryReadDnsName(packet, ref srvOff, out var hostTarget))
                            srvByInstance[name] = (port, hostTarget, ttl);
                    }
                    break;

                case TypeTxt:
                    txtByInstance[name] = (ParseTxtRecords(packet.Slice(rdataStart, rdLen)), ttl);
                    break;

                case TypeA:
                    if (rdLen == 4)
                        aByHost[name] = new IPAddress(packet.Slice(rdataStart, 4)).ToString();
                    break;
            }

            offset = rdataEnd;
        }

        var instance = ptrInstance;
        if (string.IsNullOrEmpty(instance))
        {
            foreach (var key in txtByInstance.Keys)
            {
                if (key.EndsWith("." + ServiceType, StringComparison.OrdinalIgnoreCase))
                {
                    instance = key;
                    break;
                }
            }
        }
        if (string.IsNullOrEmpty(instance)) return false;

        txtByInstance.TryGetValue(instance, out var txtEntry);
        var txt = txtEntry.Map;
        srvByInstance.TryGetValue(instance, out var srvEntry);

        var roomId = (txt is not null && txt.TryGetValue("id", out var idVal) && !string.IsNullOrWhiteSpace(idVal))
            ? idVal
            : ExtractLeadingLabel(instance);
        if (string.IsNullOrWhiteSpace(roomId)) return false;

        var roomName = (txt is not null && txt.TryGetValue("name", out var nameVal) && !string.IsNullOrWhiteSpace(nameVal))
            ? nameVal
            : roomId;

        var mapId = ArenaMapId.Arena7v7;
        if (txt is not null && txt.TryGetValue("map", out var mapStr))
            Enum.TryParse(mapStr, ignoreCase: true, out mapId);

        var format = MatchFormat.Rmuc7v7;
        if (txt is not null && txt.TryGetValue("fmt", out var fmtStr))
            Enum.TryParse(fmtStr, ignoreCase: true, out format);

        var memberCount = 1;
        if (txt is not null && txt.TryGetValue("cnt", out var cntStr) && int.TryParse(cntStr, out var cntParsed))
            memberCount = Math.Max(0, cntParsed);

        var hasPassword = txt is not null && txt.TryGetValue("pwd", out var pwdStr) && pwdStr == "1";
        var roomCode = txt is not null && txt.TryGetValue("code", out var codeStr) && IsValidRoomCode(codeStr) ? codeStr : string.Empty;
        var allowNewJoins = txt is null || !txt.TryGetValue("join", out var joinStr) || joinStr != "0";
        var broadcastInLobby = txt is null || !txt.TryGetValue("visible", out var visibleStr) || visibleStr != "0";
        var tags = txt is not null && txt.TryGetValue("tags", out var tagsStr)
            ? tagsStr.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            : Array.Empty<string>();

        var hostPid = 0;
        if (txt is not null && txt.TryGetValue("pid", out var pidStr) && int.TryParse(pidStr, out var pidParsed))
            hostPid = pidParsed;

        var portResolved = srvEntry.Port > 0 ? srvEntry.Port : 7777;
        var senderAddr = ValidIpv4(fallbackSenderIp);
        var recordAddr = !string.IsNullOrEmpty(srvEntry.Target) ? ValidIpv4(aByHost.GetValueOrDefault(srvEntry.Target)) : null;
        var hostIp = (senderAddr is not null && !IsNonLanIpv4(senderAddr))
            ? senderAddr
            : (recordAddr is not null && !IsNonLanIpv4(recordAddr) ? recordAddr : senderAddr ?? recordAddr);

        var effectiveTtl = ptrInstance is not null ? ptrTtl : (srvEntry.Port > 0 ? srvEntry.Ttl : txtEntry.Ttl);
        if (ptrInstance is not null && ptrTtl == 0) effectiveTtl = 0;
        if (srvEntry.Port > 0 && srvEntry.Ttl == 0) effectiveTtl = 0;
        if (txt is not null && txtEntry.Ttl == 0) effectiveTtl = 0;

        announcement = new MdnsServiceAnnouncement(
            RoomId: roomId,
            RoomName: roomName,
            HostIp: (hostIp ?? IPAddress.Loopback).ToString(),
            Port: portResolved,
            MapId: mapId,
            Format: format,
            MemberCount: memberCount,
            HostPid: hostPid,
            HasPassword: hasPassword,
            TtlSeconds: effectiveTtl,
            RoomCode: roomCode,
            AllowNewJoins: allowNewJoins,
            BroadcastInLobby: broadcastInLobby,
            Tags: tags);
        return true;
    }

    public static Task<IReadOnlyList<IPAddress>> RefreshMulticastInterfacesAsync(bool allowLan)
    {
        if (!allowLan) return Task.FromResult<IReadOnlyList<IPAddress>>([]);
        lock (InterfaceGate)
        {
            if (_cached != null && Environment.TickCount64 < _expires) return Task.FromResult(_cached);
            if (_pending is { IsCompleted: false }) return _pending;
            return _pending = Task.Run(() =>
            {
                var addresses = ReadMulticastInterfaces();
                lock (InterfaceGate)
                {
                    _expires = Environment.TickCount64 + 3000;
                    _cached = addresses;
                }
                return addresses;
            });
        }
    }

    public static IEnumerable<IPAddress> MulticastInterfaces() => Volatile.Read(ref _cached) ?? [];

    private static IReadOnlyList<IPAddress> ReadMulticastInterfaces()
    {
        var result = new List<(IPAddress Addr, bool HasGateway)>();
        var virtualIps = new HashSet<string>(StringComparer.Ordinal);
        NetworkInterface[] interfaces;
        try { interfaces = NetworkInterface.GetAllNetworkInterfaces(); }
        catch (NetworkInformationException) { return []; }

        foreach (var nic in interfaces)
        {
            try
            {
                if (nic.OperationalStatus != OperationalStatus.Up
                    || nic.NetworkInterfaceType is NetworkInterfaceType.Loopback or NetworkInterfaceType.Tunnel)
                {
                    continue;
                }

                var props = nic.GetIPProperties();
                var isVirtual = IsVirtualInterface(nic.Name, nic.Description);
                if (isVirtual)
                {
                    foreach (var uni in props.UnicastAddresses)
                    {
                        if (uni.Address.AddressFamily == AddressFamily.InterNetwork)
                            virtualIps.Add(uni.Address.ToString());
                    }
                    continue;
                }

                var hasGateway = props.GatewayAddresses.Any(g => g.Address.AddressFamily == AddressFamily.InterNetwork
                    && !g.Address.Equals(IPAddress.Any));

                foreach (var uni in props.UnicastAddresses)
                {
                    var addr = uni.Address;
                    if (IsNonLanIpv4(addr))
                        continue;
                    result.Add((addr, hasGateway));
                }
            }
            catch (NetworkInformationException) { }
        }

        Volatile.Write(ref _cachedVirtualIps, virtualIps);

        return result
            .OrderByDescending(item => item.HasGateway)
            .Select(item => item.Addr)
            .Distinct()
            .ToArray();
    }

    private static IPAddress? ValidIpv4(string? text) =>
        IPAddress.TryParse(text, out var ip) && ip.AddressFamily == AddressFamily.InterNetwork
            && !ip.Equals(IPAddress.Any) ? ip : null;

    private static Dictionary<string, string> ParseTxtRecords(ReadOnlySpan<byte> rdata)
    {
        var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var i = 0;
        while (i < rdata.Length)
        {
            var len = rdata[i++];
            if (len == 0 || i + len > rdata.Length) break;
            var str = Encoding.UTF8.GetString(rdata.Slice(i, len));
            i += len;
            var eq = str.IndexOf('=');
            if (eq > 0)
                map[str[..eq]] = str[(eq + 1)..];
        }
        return map;
    }

    private static void WriteResourceRecord(MemoryStream ms, string name, ushort rType, ushort rClass, uint ttl, byte[] rdata)
    {
        WriteDnsName(ms, name);
        WriteU16(ms, rType);
        WriteU16(ms, rClass);
        WriteU32(ms, ttl);
        WriteU16(ms, (ushort)rdata.Length);
        ms.Write(rdata, 0, rdata.Length);
    }

    private static void WriteDnsName(MemoryStream ms, string fqdn)
    {
        var labels = fqdn.TrimEnd('.').Split('.', StringSplitOptions.RemoveEmptyEntries);
        foreach (var label in labels)
        {
            var bytes = Encoding.UTF8.GetBytes(label);
            var len = Math.Min(bytes.Length, 63);
            ms.WriteByte((byte)len);
            ms.Write(bytes, 0, len);
        }
        ms.WriteByte(0);
    }

    private static bool TryReadDnsName(ReadOnlySpan<byte> packet, ref int offset, out string name)
    {
        name = string.Empty;
        var sb = new StringBuilder(64);
        var pos = offset;
        var jumped = false;
        var hops = 0;

        while (pos < packet.Length)
        {
            var len = packet[pos];
            if (len == 0)
            {
                if (!jumped) offset = pos + 1;
                if (sb.Length > 0) sb.Append('.');
                name = sb.ToString();
                return true;
            }

            if ((len & 0xC0) == 0xC0)
            {
                if (pos + 1 >= packet.Length) return false;
                var ptr = ((len & 0x3F) << 8) | packet[pos + 1];
                if (ptr >= packet.Length || ++hops > 16) return false;
                if (!jumped) offset = pos + 2;
                jumped = true;
                pos = ptr;
                continue;
            }

            if ((len & 0xC0) != 0) return false;
            pos++;
            if (pos + len > packet.Length) return false;
            if (sb.Length > 0) sb.Append('.');
            sb.Append(Encoding.UTF8.GetString(packet.Slice(pos, len)));
            pos += len;
        }

        return false;
    }

    private static string SanitizeLabel(string raw, string fallback)
    {
        if (string.IsNullOrWhiteSpace(raw)) return fallback;
        var sb = new StringBuilder(Math.Min(raw.Length, 48));
        foreach (var ch in raw)
        {
            if (char.IsLetterOrDigit(ch) || ch is '-' or '_')
                sb.Append(ch);
            if (sb.Length >= 48) break;
        }
        return sb.Length > 0 ? sb.ToString() : fallback;
    }

    private static string SanitizeTxtValue(string raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return string.Empty;
        var sb = new StringBuilder(Math.Min(raw.Length, 120));
        foreach (var ch in raw)
        {
            if (char.IsLetterOrDigit(ch) || ch is '-' or '_' or ',' or '.')
                sb.Append(ch);
            if (sb.Length >= 120) break;
        }
        return sb.ToString();
    }

    private static string ExtractLeadingLabel(string fqdn)
    {
        var dot = fqdn.IndexOf('.');
        return dot > 0 ? fqdn[..dot] : fqdn;
    }

    private static void WriteU16(MemoryStream ms, ushort value)
    {
        Span<byte> buf = stackalloc byte[2];
        BinaryPrimitives.WriteUInt16BigEndian(buf, value);
        ms.Write(buf);
    }

    private static void WriteU32(MemoryStream ms, uint value)
    {
        Span<byte> buf = stackalloc byte[4];
        BinaryPrimitives.WriteUInt32BigEndian(buf, value);
        ms.Write(buf);
    }
}

/// <summary>
/// Standards-compliant mDNS / DNS-SD (RFC 6762 / RFC 6763) LAN room discovery for "_simmaster._udp.local."
/// on multicast 224.0.0.251:5353, with loopback-safe mode for isolated automated tests.
/// </summary>
public sealed class LanDiscoveryService : IDisposable
{
    public const int DefaultDiscoveryPort = MdnsCodec.StandardMdnsPort;

    private const int QueryMs = 5000;
    private const int AnnounceMs = 2500;
    private const int ReplyMs = 200;
    private const int ExpiryMs = 10000;

    private int _replyPending;
    private readonly int _discoveryPort;
    private readonly bool _loopbackOnly;
    private readonly RollingLogger _logger;
    private readonly ConcurrentDictionary<string, DiscoveredLanRoom> _rooms = new();
    private CancellationTokenSource? _listenerCts;
    private Task? _listenerTask;
    private Socket? _listenerSocket;
    private bool _listeningLanVisible;

    private CancellationTokenSource? _beaconCts;
    private Task? _beaconTask;
    private volatile Func<LanBeaconPacket?>? _activePacketProvider;
    private LanBeaconPacket? _lastAnnouncedPacket;
    private bool _broadcastingLanVisible;

    public event Action<IReadOnlyList<DiscoveredLanRoom>>? RoomsUpdated;

    public int ListeningPort => (_listenerSocket?.LocalEndPoint as IPEndPoint)?.Port ?? 0;

    public LanDiscoveryService(RollingLogger logger, int discoveryPort = DefaultDiscoveryPort, bool loopbackOnly = false)
    {
        _logger = logger;
        _discoveryPort = discoveryPort;
        _loopbackOnly = loopbackOnly;
    }

    public IReadOnlyList<DiscoveredLanRoom> GetDiscoveredRooms()
    {
        PruneExpired();
        return _rooms.Values
            .OrderByDescending(r => r.LastSeenUtc)
            .ToList();
    }

    public void StartListening(bool lanVisible = false)
    {
        var effectiveLanVisible = lanVisible && !_loopbackOnly;
        if (_listenerTask is not null && _listeningLanVisible == effectiveLanVisible)
        {
            if (_listenerSocket is { } listener)
                ObserveTask(Task.Run(() => SendDiscovery(listener, effectiveLanVisible)), nameof(StartListening));
            return;
        }

        StopListening();
        _listeningLanVisible = effectiveLanVisible;
        _listenerCts = new CancellationTokenSource();
        var ct = _listenerCts.Token;

        try
        {
            var socket = CreateMdnsSocket(effectiveLanVisible, _discoveryPort);
            _listenerSocket = socket;
            _listenerTask = Task.Run(async () =>
            {
                if (effectiveLanVisible)
                {
                    await MdnsCodec.RefreshMulticastInterfacesAsync(true).ConfigureAwait(false);
                    if (ct.IsCancellationRequested) return;
                    JoinGroups(socket);
                }
                await ListenLoopAsync(socket, effectiveLanVisible, ct).ConfigureAwait(false);
            }, ct);
            ObserveTask(_listenerTask, nameof(StartListening));
            ObserveTask(Task.Run(() => QueryLoopAsync(socket, effectiveLanVisible, ct), ct), nameof(QueryLoopAsync));
            _logger.Info("LAN", $"mDNS/DNS-SD listener started for {MdnsCodec.ServiceType} on {(effectiveLanVisible ? MdnsCodec.MulticastGroupString : "127.0.0.1")}:{ListeningPort}.");
        }
        catch (Exception ex)
        {
            _logger.Warn("LAN", $"mDNS listener could not bind port {_discoveryPort}: {ex.Message}");
        }
    }

    public void StopListening()
    {
        _listenerCts?.Cancel();
        _listenerSocket?.Dispose();
        _listenerCts?.Dispose();
        _listenerSocket = null;
        _listenerCts = null;
        _listenerTask = null;
    }

    public void StartBroadcasting(Func<LanBeaconPacket?> packetProvider, bool lanVisible = false)
    {
        StopBroadcasting();
        var effectiveLanVisible = lanVisible && !_loopbackOnly;
        _activePacketProvider = packetProvider;
        _broadcastingLanVisible = effectiveLanVisible;
        _beaconCts = new CancellationTokenSource();
        var ct = _beaconCts.Token;
        _beaconTask = Task.Run(() => AnnounceAndRespondLoopAsync(packetProvider, effectiveLanVisible, ct), ct);
        ObserveTask(_beaconTask, nameof(StartBroadcasting));
    }

    public void StopBroadcasting()
    {
        var lastPacket = Interlocked.Exchange(ref _lastAnnouncedPacket, null);
        var wasLanVisible = _broadcastingLanVisible;
        _activePacketProvider = null;

        _beaconCts?.Cancel();
        _beaconCts?.Dispose();
        _beaconCts = null;
        _beaconTask = null;

        if (lastPacket is not null)
            SendGoodbyeBestEffort(lastPacket, wasLanVisible && !_loopbackOnly);
    }

    private Socket CreateMdnsSocket(bool multicastLan, int bindPort)
    {
        var socket = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp);
        try
        {
            PlatformServices.EnableUdpPortSharing(socket);
            var bindIp = multicastLan ? IPAddress.Any : IPAddress.Loopback;
            socket.Bind(new IPEndPoint(bindIp, bindPort));
        }
        catch
        {
            socket.Dispose();
            throw;
        }

        if (multicastLan)
        {
            try
            {
                socket.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.MulticastLoopback, true);
                socket.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.MulticastTimeToLive, 255);
            }
            catch (SocketException ex) { _logger.Warn("LAN", $"mDNS multicast setup: {ex.Message}"); }
        }
        return socket;
    }

    private void JoinGroups(Socket socket)
    {
        foreach (var address in MdnsCodec.MulticastInterfaces())
        {
            try
            {
                socket.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.AddMembership,
                    new MulticastOption(MdnsCodec.MulticastAddress, address));
            }
            catch (ObjectDisposedException) { return; }
            catch (SocketException ex) { _logger.Warn("LAN", $"mDNS join {address}: {ex.Message}"); }
        }
    }

    private void SendDiscovery(Socket socket, bool multicastLan, LanBeaconPacket? packet = null, uint ttl = 120)
    {
        var query = packet is null ? MdnsCodec.BuildPtrQuery() : null;
        void Send(IPAddress local, IPAddress destination)
        {
            var bytes = query ?? MdnsCodec.BuildServiceResponse(packet!, local, ttl);
            try
            {
                lock (socket)
                {
                    if (!IPAddress.IsLoopback(local))
                        socket.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.MulticastInterface, local.GetAddressBytes());
                    var port = _discoveryPort == 0 ? ListeningPort : _discoveryPort;
                    if (port > 0) socket.SendTo(bytes, new IPEndPoint(destination, port));
                }
            }
            catch (SocketException ex) { _logger.Warn("LAN", $"mDNS send {local} -> {destination}: {ex.Message}"); }
            catch (ObjectDisposedException) { return; }
        }

        Send(IPAddress.Loopback, IPAddress.Loopback);
        if (multicastLan)
        {
            foreach (var local in MdnsCodec.MulticastInterfaces())
                Send(local, MdnsCodec.MulticastAddress);
        }
    }

    private async Task QueryLoopAsync(Socket socket, bool multicastLan, CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                if (multicastLan) await MdnsCodec.RefreshMulticastInterfacesAsync(true).ConfigureAwait(false);
                SendDiscovery(socket, multicastLan);
                for (var elapsed = 0; elapsed < QueryMs; elapsed += 250)
                {
                    await Task.Delay(250, ct).ConfigureAwait(false);
                    if (PruneExpired()) NotifyUpdated();
                }
            }
            catch (OperationCanceledException) { break; }
            catch (ObjectDisposedException) { break; }
            catch (Exception ex)
            {
                _logger.Warn("LAN", $"mDNS request: {ex.Message}");
                try { await Task.Delay(1000, ct).ConfigureAwait(false); } catch (OperationCanceledException) { break; }
            }
        }
    }

    private async Task ListenLoopAsync(Socket socket, bool multicastLan, CancellationToken ct)
    {
        var buffer = new byte[4096];
        EndPoint remote = new IPEndPoint(IPAddress.Any, 0);

        while (!ct.IsCancellationRequested)
        {
            try
            {
                var result = await socket.ReceiveFromAsync(buffer, SocketFlags.None, remote, ct).ConfigureAwait(false);
                if (result.ReceivedBytes < 12) continue;

                var senderIp = result.RemoteEndPoint is IPEndPoint ep ? ep.Address.ToString() : "127.0.0.1";
                if (!MdnsCodec.TryParsePacket(buffer.AsSpan(0, result.ReceivedBytes), senderIp, out var isQuery, out var ann))
                    continue;

                if (isQuery)
                {
                    _ = ReplyToQueryAsync(socket, multicastLan && _broadcastingLanVisible, ct);
                    continue;
                }

                if (ann is null) continue;

                if (ann.IsGoodbye)
                {
                    if (_rooms.TryRemove(ann.RoomId, out _))
                        NotifyUpdated();
                    continue;
                }

                UpsertDiscoveredRoom(ann);
                PruneExpired();
                NotifyUpdated();
            }
            catch (OperationCanceledException) { break; }
            catch (ObjectDisposedException) { break; }
            catch (Exception ex)
            {
                _logger.Warn("LAN", $"mDNS receive warning: {ex.Message}");
                try { await Task.Delay(200, ct).ConfigureAwait(false); } catch (OperationCanceledException) { break; }
            }
        }
    }

    /// <summary>
    /// Merges a discovered mDNS announcement while preventing loopback, non-LAN (e.g. 198.18.0.0/15, 169.254.0.0/16),
    /// or virtual-NIC sender IPs from overwriting an already-discovered physical RFC1918 LAN IP for the same room.
    /// </summary>
    internal DiscoveredLanRoom UpsertDiscoveredRoom(
        MdnsServiceAnnouncement ann,
        DateTimeOffset? nowUtc = null,
        IReadOnlySet<string>? virtualNicIps = null)
    {
        var now = nowUtc ?? DateTimeOffset.UtcNow;
        var vIps = virtualNicIps ?? MdnsCodec.VirtualInterfaceIps();

        return _rooms.AddOrUpdate(
            ann.RoomId,
            _ => BuildRoom(ann, ann.HostIp, now),
            (_, existing) =>
            {
                var existingFresh = (now - existing.LastSeenUtc) <= TimeSpan.FromMilliseconds(ExpiryMs);
                var effectiveHostIp = existingFresh && ShouldPreserveExistingHostIp(existing.HostIp, ann.HostIp, vIps)
                    ? existing.HostIp
                    : ann.HostIp;
                return BuildRoom(ann, effectiveHostIp, now);
            });
    }

    internal static bool ShouldPreserveExistingHostIp(string existingHostIp, string incomingHostIp, IReadOnlySet<string> virtualNicIps)
    {
        var existingRank = ClassifyHostIpPriority(existingHostIp, virtualNicIps);
        var incomingRank = ClassifyHostIpPriority(incomingHostIp, virtualNicIps);
        return existingRank > incomingRank && existingRank >= 2;
    }

    private static int ClassifyHostIpPriority(string? ipText, IReadOnlySet<string> virtualNicIps)
    {
        if (string.IsNullOrWhiteSpace(ipText) || !IPAddress.TryParse(ipText, out var ip))
            return 0;
        if (MdnsCodec.IsNonLanIpv4(ip) || virtualNicIps.Contains(ip.ToString()))
            return 1;
        return MdnsCodec.IsRfc1918Ipv4(ip) ? 3 : 2;
    }

    private static DiscoveredLanRoom BuildRoom(MdnsServiceAnnouncement ann, string hostIp, DateTimeOffset lastSeenUtc) =>
        new(
            RoomId: ann.RoomId,
            RoomName: ann.RoomName,
            HostIp: hostIp,
            Port: ann.Port,
            MapId: ann.MapId,
            Format: ann.Format,
            MemberCount: ann.MemberCount,
            HostPid: ann.HostPid,
            LastSeenUtc: lastSeenUtc,
            HasPassword: ann.HasPassword,
            RoomCode: ann.RoomCode,
            AllowNewJoins: ann.AllowNewJoins,
            BroadcastInLobby: ann.BroadcastInLobby,
            Tags: ann.Tags);

    private async Task AnnounceAndRespondLoopAsync(Func<LanBeaconPacket?> packetProvider, bool effectiveLanVisible, CancellationToken ct)
    {
        using var sender = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp);
        if (effectiveLanVisible)
        {
            sender.Bind(new IPEndPoint(IPAddress.Any, 0));
            try
            {
                sender.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.MulticastLoopback, true);
                sender.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.MulticastTimeToLive, 255);
            }
            catch (SocketException ex) { _logger.Warn("LAN", $"mDNS multicast options: {ex.Message}"); }
        }
        else
        {
            sender.Bind(new IPEndPoint(IPAddress.Loopback, 0));
        }

        Socket? responder = null;
        Task? responderTask = null;
        if (effectiveLanVisible)
        {
            try
            {
                await MdnsCodec.RefreshMulticastInterfacesAsync(true).ConfigureAwait(false);
                responder = CreateMdnsSocket(true, _discoveryPort);
                JoinGroups(responder);
                responderTask = Task.Run(() => RespondOnlyLoopAsync(responder, sender, true, ct), ct);
            }
            catch (SocketException ex)
            {
                _logger.Warn("LAN", $"mDNS responder: {ex.Message}");
                responder?.Dispose();
                responder = null;
            }
        }

        try
        {
            while (!ct.IsCancellationRequested)
            {
                try
                {
                    var packet = packetProvider();
                    if (packet is not null)
                    {
                        _lastAnnouncedPacket = packet;
                        if (effectiveLanVisible) await MdnsCodec.RefreshMulticastInterfacesAsync(true).ConfigureAwait(false);
                        if (ct.IsCancellationRequested) break;
                        SendDiscovery(sender, effectiveLanVisible, packet);
                    }

                    if (PruneExpired()) NotifyUpdated();
                    await Task.Delay(AnnounceMs, ct).ConfigureAwait(false);
                }
                catch (OperationCanceledException) { break; }
                catch (Exception ex)
                {
                    _logger.Warn("LAN", $"mDNS announce warning: {ex.Message}");
                    try { await Task.Delay(1000, ct).ConfigureAwait(false); } catch (OperationCanceledException) { break; }
                }
            }
        }
        finally
        {
            responder?.Dispose();
            ObserveTask(responderTask, nameof(AnnounceAndRespondLoopAsync));
        }
    }

    private void ObserveTask(Task? task, string operation)
    {
        if (task is null || task.IsCompletedSuccessfully) return;
        _ = ReportTaskFaultAsync(task, operation);
    }

    private async Task ReportTaskFaultAsync(Task task, string operation)
    {
        try { await task.ConfigureAwait(false); }
        catch (OperationCanceledException) when (task.IsCanceled) { }
        catch (Exception ex) { _logger.Error("LAN", $"{operation} failed: {ex.Message}", ex); }
    }

    private async Task RespondOnlyLoopAsync(Socket responder, Socket sender, bool multicastLan, CancellationToken ct)
    {
        var buf = new byte[2048];
        EndPoint remote = new IPEndPoint(IPAddress.Any, 0);

        while (!ct.IsCancellationRequested)
        {
            try
            {
                var res = await responder.ReceiveFromAsync(buf, SocketFlags.None, remote, ct).ConfigureAwait(false);
                if (res.ReceivedBytes < 12) continue;
                if (MdnsCodec.TryParsePacket(buf.AsSpan(0, res.ReceivedBytes), "127.0.0.1", out var isQuery, out _) && isQuery)
                    _ = ReplyToQueryAsync(sender, multicastLan, ct);
            }
            catch (OperationCanceledException) { break; }
            catch (ObjectDisposedException) { break; }
            catch (Exception ex)
            {
                _logger.Warn("LAN", $"mDNS request: {ex.Message}");
                try { await Task.Delay(200, ct).ConfigureAwait(false); } catch (OperationCanceledException) { break; }
            }
        }
    }

    private async Task ReplyToQueryAsync(Socket socket, bool multicastLan, CancellationToken ct)
    {
        if (_activePacketProvider == null || Interlocked.Exchange(ref _replyPending, 1) != 0) return;
        try
        {
            await Task.Delay(ReplyMs, ct).ConfigureAwait(false);
            if (_activePacketProvider?.Invoke() is { } room) SendDiscovery(socket, multicastLan, room);
        }
        catch (OperationCanceledException) { }
        catch (Exception ex) { _logger.Warn("LAN", $"mDNS reply failed: {ex.Message}"); }
        finally { Volatile.Write(ref _replyPending, 0); }
    }

    private void SendGoodbyeBestEffort(LanBeaconPacket packet, bool multicastLan)
    {
        try
        {
            using var sender = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp);
            sender.Bind(new IPEndPoint(multicastLan ? IPAddress.Any : IPAddress.Loopback, 0));
            if (multicastLan) sender.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.MulticastTimeToLive, 255);
            SendDiscovery(sender, multicastLan, packet, ttl: 0);
        }
        catch (Exception ex) { _logger.Warn("LAN", $"mDNS goodbye: {ex.Message}"); }
    }

    private bool PruneExpired()
    {
        var cutoff = DateTimeOffset.UtcNow.AddMilliseconds(-ExpiryMs);
        var removed = false;
        foreach (var (id, room) in _rooms)
        {
            if (room.LastSeenUtc < cutoff && _rooms.TryRemove(id, out _))
                removed = true;
        }
        return removed;
    }

    private void NotifyUpdated() => RoomsUpdated?.Invoke(GetDiscoveredRooms());

    public void Dispose()
    {
        StopBroadcasting();
        StopListening();
    }
}
