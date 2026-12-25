using L = SimMaster.Core.LocalizationService;
using System.Buffers.Binary;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text;
using SimMaster.Core;

namespace SimMaster.Net;

public sealed record LocalLanEndpoint(string IpAddress, string InterfaceName, string Tag,
    bool IsRecommended, bool IsVirtual, bool IsLoopback);

public sealed record LocalIpv4Candidate(IPAddress Address, string InterfaceName, string Description,
    NetworkInterfaceType Type, bool HasGateway);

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
/// Pure-.NET zero-dependency RFC 6762 (mDNS) / RFC 6763 (DNS-SD) wire encoder and decoder
/// for service type "_simmaster._udp.local." on 224.0.0.251:5353.
/// Supports standard PTR queries, authoritative PTR+SRV+TXT+A responses, DNS name compression,
/// and RFC 6762 §10.1 TTL=0 goodbye packets.
/// </summary>
public static class MdnsCodec
{
    public const string BeaconMagic = "SIMMASTER_LAN_V2";
    public const string ServiceType = "_simmaster._udp.local.";
    public const string MulticastGroupString = "224.0.0.251";
    public static readonly IPAddress MulticastAddress = IPAddress.Parse(MulticastGroupString);
    public const int StandardMdnsPort = 5353;

    public const ushort TypeA = 1;
    public const ushort TypePtr = 12;
    public const ushort TypeTxt = 16;
    public const ushort TypeSrv = 33;
    public const ushort TypeAny = 255;
    public const ushort ClassIn = 1;
    public const ushort ClassInCacheFlush = 0x8001;

    /// <summary>
    /// Encodes a standard RFC 6762 mDNS PTR query for "_simmaster._udp.local.".
    /// </summary>
    public static byte[] BuildPtrQuery(string serviceType = ServiceType)
    {
        using var ms = new MemoryStream(64);
        // Header: ID=0, Flags=0x0000 (standard query), QDCOUNT=1, AN=0, NS=0, AR=0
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

    /// <summary>
    /// Encodes a standard RFC 6762 / 6763 authoritative response containing PTR, SRV, TXT, and A records.
    /// Pass ttlSeconds = 0 to produce an RFC 6762 §10.1 Goodbye packet.
    /// </summary>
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
            $"code={(RoomCode.IsValid(room.RoomCode) ? room.RoomCode : string.Empty)}",
            $"join={(room.AllowNewJoins ? "1" : "0")}",
            $"visible={(room.BroadcastInLobby ? "1" : "0")}",
            $"tags={SanitizeTxtValue(string.Join(',', (room.Tags ?? Array.Empty<string>()).Take(4)))}"
        };

        using var ms = new MemoryStream(512);
        // Header: ID=0, Flags=0x8400 (QR=1 Authoritative Answer), QD=0, AN=4, NS=0, AR=0
        WriteU16(ms, 0);
        WriteU16(ms, 0x8400);
        WriteU16(ms, 0);
        WriteU16(ms, 4);
        WriteU16(ms, 0);
        WriteU16(ms, 0);

        // 1. PTR: _simmaster._udp.local. -> <instanceName>
        using (var rdata = new MemoryStream(96))
        {
            WriteDnsName(rdata, instanceName);
            WriteResourceRecord(ms, ServiceType, TypePtr, ClassIn, ttlSeconds, rdata.ToArray());
        }

        // 2. SRV: <instanceName> -> priority=0, weight=0, port, target=<hostTarget>
        using (var rdata = new MemoryStream(96))
        {
            WriteU16(rdata, 0);
            WriteU16(rdata, 0);
            WriteU16(rdata, (ushort)Math.Clamp(room.Port, 1, 65535));
            WriteDnsName(rdata, hostTarget);
            WriteResourceRecord(ms, instanceName, TypeSrv, ClassInCacheFlush, ttlSeconds, rdata.ToArray());
        }

        // 3. TXT: <instanceName> -> DNS-SD key=value character-strings (RFC 6763 §6)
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

        // 4. A: <hostTarget> -> IPv4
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

        // Parse Questions
        for (var i = 0; i < qdCount; i++)
        {
            if (!TryReadDnsName(packet, ref offset, out var qName)) return false;
            if (offset + 4 > packet.Length) return false;
            var qType = BinaryPrimitives.ReadUInt16BigEndian(packet.Slice(offset, 2));
            offset += 4; // QTYPE + QCLASS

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
            // rClass at offset + 2 (2 bytes)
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
                    var kv = ParseTxtRecords(packet.Slice(rdataStart, rdLen));
                    txtByInstance[name] = (kv, ttl);
                    break;

                case TypeA:
                    if (rdLen == 4)
                    {
                        var ip = new IPAddress(packet.Slice(rdataStart, 4)).ToString();
                        aByHost[name] = ip;
                    }
                    break;
            }

            offset = rdataEnd;
        }

        // Resolve target instance belonging to _simmaster._udp.local.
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
        var roomCode = txt is not null && txt.TryGetValue("code", out var codeStr) && RoomCode.IsValid(codeStr) ? codeStr : string.Empty;
        var allowNewJoins = txt is null || !txt.TryGetValue("join", out var joinStr) || joinStr != "0";
        var broadcastInLobby = txt is null || !txt.TryGetValue("visible", out var visibleStr) || visibleStr != "0";
        var tags = txt is not null && txt.TryGetValue("tags", out var tagsStr)
            ? tagsStr.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            : Array.Empty<string>();

        var hostPid = 0;
        if (txt is not null && txt.TryGetValue("pid", out var pidStr) && int.TryParse(pidStr, out var pidParsed))
            hostPid = pidParsed;

        var portResolved = srvEntry.Port > 0 ? srvEntry.Port : 7777;
        // The datagram arrived on a usable route. A multihomed host may advertise another NIC.
        var hostIp = ValidIpv4(fallbackSenderIp);
        if (hostIp is null && !string.IsNullOrEmpty(srvEntry.Target))
            hostIp = ValidIpv4(aByHost.GetValueOrDefault(srvEntry.Target));

        // If any core record carries TTL=0, treat as RFC 6762 §10.1 Goodbye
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

    private static IPAddress? ValidIpv4(string? text) =>
        IPAddress.TryParse(text, out var ip) && ip.AddressFamily == AddressFamily.InterNetwork
            && !ip.Equals(IPAddress.Any) ? ip : null;

    private static readonly string[] VirtualMarkers =
    [
        "vmware", "vmnet", "virtualbox", "vbox", "hyper-v", "vethernet", "wsl", "docker", "br-", "veth",
        "zerotier", "tailscale", "wireguard", "openvpn", "clash", "mihomo", "wintun", "tap", "tun", "npcap",
        "hamachi", "radmin", "bluetooth", L.Get("mdnsCodec.Bluetooth"), "vpn"
    ];

    private static bool IsVirtualAdapter(LocalIpv4Candidate nic) =>
        nic.Type == NetworkInterfaceType.Tunnel || VirtualMarkers.Any(marker =>
            nic.InterfaceName.Contains(marker, StringComparison.OrdinalIgnoreCase) ||
            nic.Description.Contains(marker, StringComparison.OrdinalIgnoreCase));

    private static bool IsPrivate(IPAddress address) => address.GetAddressBytes() is
        [10, ..] or [192, 168, ..] or [172, >= 16 and <= 31, ..];

    private static bool IsLinkLocal(IPAddress address) => address.GetAddressBytes() is [169, 254, ..];

    private static string InterfaceTag(string name)
    {
        if (name.Contains("WSL", StringComparison.OrdinalIgnoreCase)) return "WSL";
        var tag = name.Replace("VMware Network Adapter ", "", StringComparison.OrdinalIgnoreCase)
            .Replace("vEthernet (", "", StringComparison.OrdinalIgnoreCase).TrimEnd(')').Trim();
        return tag.Length > 14 ? tag[..13] + "…" : tag;
    }

    public static IReadOnlyList<LocalLanEndpoint> RankListeningIpv4Endpoints(IEnumerable<LocalIpv4Candidate> candidates)
    {
        var active = candidates.Where(nic => nic.Type != NetworkInterfaceType.Loopback
            && nic.Address.AddressFamily == AddressFamily.InterNetwork && !nic.Address.Equals(IPAddress.Any)
            && !IPAddress.IsLoopback(nic.Address)).ToArray();
        var hasAssignedAddress = active.Any(nic => !IsLinkLocal(nic.Address));
        var endpoints = active.Where(nic => !hasAssignedAddress || !IsLinkLocal(nic.Address))
            .Select(nic => (Nic: nic, Virtual: IsVirtualAdapter(nic)))
            .OrderBy(item => item.Virtual)
            .ThenByDescending(item => item.Nic.HasGateway)
            .ThenByDescending(item => IsPrivate(item.Nic.Address))
            .ThenByDescending(item => item.Nic.Type is NetworkInterfaceType.Ethernet or NetworkInterfaceType.Wireless80211)
            .ThenBy(item => item.Nic.InterfaceName, StringComparer.OrdinalIgnoreCase)
            .ThenBy(item => item.Nic.Address.ToString(), StringComparer.Ordinal)
            .DistinctBy(item => item.Nic.Address)
            .Select(item => new LocalLanEndpoint(item.Nic.Address.ToString(), item.Nic.InterfaceName,
                InterfaceTag(item.Nic.InterfaceName), false, item.Virtual, false)).ToList();
        endpoints.Add(new("127.0.0.1", "Loopback", L.Get("mdnsCodec.Local"), false, false, true));
        endpoints[0] = endpoints[0] with { IsRecommended = true };
        return endpoints;
    }

    private static readonly object InterfaceGate = new();
    private static Task<IReadOnlyList<LocalLanEndpoint>>? _pending;
    private static IReadOnlyList<LocalLanEndpoint>? _cached;
    private static long _expires;

    public static Task<IReadOnlyList<LocalLanEndpoint>> ListeningEndpointsAsync(bool allowLan)
    {
        if (!allowLan) return Task.FromResult(RankListeningIpv4Endpoints([]));
        lock (InterfaceGate)
        {
            if (_cached != null && Environment.TickCount64 < _expires) return Task.FromResult(_cached);
            if (_pending is { IsCompleted: false }) return _pending;
            return _pending = Task.Run(() =>
            {
                var endpoints = ReadInterfaces();
                lock (InterfaceGate)
                {
                    _expires = Environment.TickCount64 + 3000;
                    _cached = endpoints;
                }
                return endpoints;
            });
        }
    }

    private static IReadOnlyList<LocalLanEndpoint> ReadInterfaces()
    {
        var candidates = new List<LocalIpv4Candidate>();
        NetworkInterface[] interfaces;
        try { interfaces = NetworkInterface.GetAllNetworkInterfaces(); }
        catch (NetworkInformationException) { return RankListeningIpv4Endpoints(candidates); }
        foreach (var nic in interfaces)
        {
            try
            {
                if (nic.OperationalStatus != OperationalStatus.Up || nic.NetworkInterfaceType == NetworkInterfaceType.Loopback)
                    continue;
                var properties = nic.GetIPProperties();
                var gateway = properties.GatewayAddresses.Any(g => g.Address.AddressFamily == AddressFamily.InterNetwork
                    && !g.Address.Equals(IPAddress.Any));
                foreach (var address in properties.UnicastAddresses)
                    candidates.Add(new(address.Address, nic.Name, nic.Description, nic.NetworkInterfaceType, gateway));
            }
            catch (NetworkInformationException) { /* Interface disappeared during enumeration. */ }
        }
        return RankListeningIpv4Endpoints(candidates);
    }

    internal static IEnumerable<IPAddress> MulticastInterfaces() => (Volatile.Read(ref _cached) ?? [])
        .Where(endpoint => !endpoint.IsLoopback).Select(endpoint => IPAddress.Parse(endpoint.IpAddress))
        .Where(address => !IsLinkLocal(address));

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

            if ((len & 0xC0) != 0) return false; // invalid label type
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
