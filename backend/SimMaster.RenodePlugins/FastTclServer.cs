using System;
using System.Collections.Concurrent;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;

namespace Antmicro.Renode.Utilities;

internal sealed class FastTclServer : IDisposable
{
    private const int MaxScatterSegments = 64;
    private const int MaxScatterBytes = 4096;
    private const int CoalesceMaxGap = 128;

    private static readonly byte[] EpPrefix = Encoding.ASCII.GetBytes("set _ep_rc [catch {");
    private static readonly byte[] EpSuffixNoEcho = Encoding.ASCII.GetBytes(
        "} _ep_msg]; if {$_ep_rc} {set _ep_out \"EP_ERR:${_ep_msg}\"} else {set _ep_out \"EP_OK:${_ep_msg}\"}; return -code exit $_ep_out");
    private static readonly byte[] ScatterCmd = Encoding.ASCII.GetBytes("emberprobe_read_scatter ");
    private static readonly byte[] VersionTok = Encoding.ASCII.GetBytes("version");
    private static readonly byte[] OcdReadCmd = Encoding.ASCII.GetBytes("ocd_read_memory ");
    private static readonly byte[] ReadCmd = Encoding.ASCII.GetBytes("read_memory ");
    private static readonly byte[] EpOkPrefix = Encoding.ASCII.GetBytes("EP_OK:");
    private static readonly byte[] EpOkOne = Encoding.ASCII.GetBytes("EP_OK:1\x1a");
    private static readonly byte[] EpErrScatter = Encoding.ASCII.GetBytes(
        "EP_ERR:invalid scatter segment: expected aligned {address 8|16|32 count}, 4096 bytes total\x1a");
    private static readonly byte[] HexDigits = Encoding.ASCII.GetBytes("0123456789abcdef");

    private readonly LiveMemServer parent;
    private readonly int requestedPort;
    private readonly int fallbackPort;
    private readonly ConcurrentDictionary<TcpClient, byte> clients = new ConcurrentDictionary<TcpClient, byte>();
    private TcpListener listener;
    private volatile bool active;

    public int BoundPort { get; private set; }

    public FastTclServer(LiveMemServer parent, int tclPort, int fallbackPort)
    {
        this.parent = parent;
        this.requestedPort = tclPort;
        this.fallbackPort = fallbackPort;
    }

    public int Start()
    {
        active = true;
        listener = new TcpListener(IPAddress.Loopback, requestedPort);
        listener.Start();
        BoundPort = ((IPEndPoint)listener.LocalEndpoint).Port;
        var t = new Thread(AcceptLoop) { IsBackground = true, Name = $"FastTclAccept:{BoundPort}" };
        t.Start();
        return BoundPort;
    }

    private void AcceptLoop()
    {
        while (active && parent.running)
        {
            try
            {
                var c = listener.AcceptTcpClient();
                c.NoDelay = true;
                clients[c] = 0;
                var t = new Thread(() => HandleTclClient(c)) { IsBackground = true, Name = $"FastTclClient:{BoundPort}" };
                t.Start();
            }
            catch when (!active || !parent.running)
            {
                break;
            }
            catch (Exception error)
            {
                Console.Error.WriteLine($"[Warn][Tcl] Accept: {error.Message}");
                break;
            }
        }
    }

    private static bool MatchAt(byte[] buf, int pos, byte[] pat)
    {
        for (int i = 0; i < pat.Length; i++)
        {
            if (buf[pos + i] != pat[i]) return false;
        }
        return true;
    }

    private static void SkipWs(byte[] buf, ref int p, int end)
    {
        while (p < end)
        {
            byte b = buf[p];
            if (b == (byte)' ' || b == (byte)'\t' || b == (byte)'\r' || b == (byte)'\n') p++;
            else break;
        }
    }

    private static bool TryParseULong(byte[] buf, ref int p, int end, out ulong val)
    {
        val = 0;
        if (p >= end) return false;
        int start = p;
        if (p + 2 <= end && buf[p] == (byte)'0' && (buf[p + 1] == (byte)'x' || buf[p + 1] == (byte)'X'))
        {
            p += 2;
            int hexStart = p;
            while (p < end)
            {
                byte b = buf[p];
                ulong d;
                if (b >= (byte)'0' && b <= (byte)'9') d = (ulong)(b - (byte)'0');
                else if (b >= (byte)'a' && b <= (byte)'f') d = (ulong)(b - (byte)'a' + 10);
                else if (b >= (byte)'A' && b <= (byte)'F') d = (ulong)(b - (byte)'A' + 10);
                else break;
                val = (val << 4) | d;
                p++;
            }
            return p > hexStart;
        }
        while (p < end)
        {
            byte b = buf[p];
            if (b >= (byte)'0' && b <= (byte)'9')
            {
                val = val * 10UL + (ulong)(b - (byte)'0');
                p++;
            }
            else break;
        }
        return p > start;
    }

    private static int WriteHexU64(byte[] dst, int pos, ulong v)
    {
        dst[pos++] = (byte)'0';
        dst[pos++] = (byte)'x';
        if (v == 0)
        {
            dst[pos++] = (byte)'0';
            return pos;
        }
        int shift = 60;
        while (shift > 0 && ((v >> shift) & 0xFUL) == 0) shift -= 4;
        for (; shift >= 0; shift -= 4)
        {
            dst[pos++] = HexDigits[(int)((v >> shift) & 0xFUL)];
        }
        return pos;
    }

    private int TryHandleFast(
        byte[] buf, int cmdStart, int cmdLen,
        byte[] outBuf, uint[] segAddr, int[] segLen, int[] segOrder,
        byte[] stageBuf, int[] segStageOff)
    {
        int minLen = EpPrefix.Length + EpSuffixNoEcho.Length;
        if (cmdLen < minLen) return -1;
        if (!MatchAt(buf, cmdStart, EpPrefix)) return -1;
        if (!MatchAt(buf, cmdStart + cmdLen - EpSuffixNoEcho.Length, EpSuffixNoEcho)) return -1;

        int innerStart = cmdStart + EpPrefix.Length;
        int innerLen = cmdLen - minLen;
        int innerEnd = innerStart + innerLen;

        // 1. emberprobe_read_scatter {addr width count} ...
        if (innerLen > ScatterCmd.Length && MatchAt(buf, innerStart, ScatterCmd))
        {
            int p = innerStart + ScatterCmd.Length;
            SkipWs(buf, ref p, innerEnd);
            int rem = innerEnd - p;
            if (rem >= VersionTok.Length && MatchAt(buf, p, VersionTok))
            {
                int p2 = p + VersionTok.Length;
                SkipWs(buf, ref p2, innerEnd);
                if (p2 == innerEnd)
                {
                    Buffer.BlockCopy(EpOkOne, 0, outBuf, 0, EpOkOne.Length);
                    return EpOkOne.Length;
                }
            }

            int segCnt = 0;
            int totalBytes = 0;
            while (p < innerEnd)
            {
                SkipWs(buf, ref p, innerEnd);
                if (p >= innerEnd) break;
                if (buf[p] != (byte)'{') return -1;
                p++;
                SkipWs(buf, ref p, innerEnd);
                if (!TryParseULong(buf, ref p, innerEnd, out ulong addr)) return -1;
                SkipWs(buf, ref p, innerEnd);
                if (!TryParseULong(buf, ref p, innerEnd, out ulong width)) return -1;
                SkipWs(buf, ref p, innerEnd);
                if (!TryParseULong(buf, ref p, innerEnd, out ulong count)) return -1;
                SkipWs(buf, ref p, innerEnd);
                if (p >= innerEnd || buf[p] != (byte)'}') return -1;
                p++;

                if (segCnt >= MaxScatterSegments || (width != 8 && width != 16 && width != 32) || count < 1)
                {
                    Buffer.BlockCopy(EpErrScatter, 0, outBuf, 0, EpErrScatter.Length);
                    return EpErrScatter.Length;
                }
                int eb = (int)(width >> 3);
                ulong byteLenU = count * (ulong)eb;
                if ((addr % (ulong)eb) != 0 || byteLenU > MaxScatterBytes
                    || addr + byteLenU > 0x100000000UL || totalBytes + (int)byteLenU > MaxScatterBytes)
                {
                    Buffer.BlockCopy(EpErrScatter, 0, outBuf, 0, EpErrScatter.Length);
                    return EpErrScatter.Length;
                }
                segAddr[segCnt] = (uint)addr;
                segLen[segCnt] = (int)byteLenU;
                segOrder[segCnt] = segCnt;
                totalBytes += (int)byteLenU;
                segCnt++;
            }
            if (segCnt == 0) return -1;

            Buffer.BlockCopy(EpOkPrefix, 0, outBuf, 0, EpOkPrefix.Length);
            int outPos = EpOkPrefix.Length;

            if (segCnt == 1)
            {
                var chunk = parent.ReadBusBytes(segAddr[0], segLen[0]);
                for (int k = 0; k < chunk.Length; k++)
                {
                    byte b = chunk[k];
                    outBuf[outPos++] = HexDigits[b >> 4];
                    outBuf[outPos++] = HexDigits[b & 15];
                }
                outBuf[outPos++] = 0x1A;
                return outPos;
            }

            // Insertion-sort segment indices by address for 16KB-bank-safe span coalescing
            for (int i = 1; i < segCnt; i++)
            {
                int key = segOrder[i];
                uint keyAddr = segAddr[key];
                int j = i - 1;
                while (j >= 0 && segAddr[segOrder[j]] > keyAddr)
                {
                    segOrder[j + 1] = segOrder[j];
                    j--;
                }
                segOrder[j + 1] = key;
            }

            int stagePos = 0;
            int s = 0;
            while (s < segCnt)
            {
                int firstIdx = segOrder[s];
                uint spanStart = segAddr[firstIdx];
                uint spanEnd = spanStart + (uint)segLen[firstIdx];
                int e = s + 1;

                // Coalesce nearby RAM reads within the same 16 KiB aligned bank (never peripherals >= 0x40000000)
                if (spanStart < 0x40000000u)
                {
                    uint bank = spanStart >> 14;
                    while (e < segCnt)
                    {
                        int nextIdx = segOrder[e];
                        uint nextStart = segAddr[nextIdx];
                        uint nextEnd = nextStart + (uint)segLen[nextIdx];
                        if (nextStart >= 0x40000000u || ((nextEnd - 1u) >> 14) != bank) break;
                        uint newEnd = nextEnd > spanEnd ? nextEnd : spanEnd;
                        if (nextStart > spanEnd + CoalesceMaxGap) break;
                        if (newEnd - spanStart > MaxScatterBytes) break;
                        spanEnd = newEnd;
                        e++;
                    }
                }

                int spanLen = (int)(spanEnd - spanStart);
                var chunk = parent.ReadBusBytes(spanStart, spanLen);
                Buffer.BlockCopy(chunk, 0, stageBuf, stagePos, spanLen);
                for (int k = s; k < e; k++)
                {
                    int idx = segOrder[k];
                    int off = stagePos + (int)(segAddr[idx] - spanStart);
                    segStageOff[idx] = off;
                }
                stagePos += spanLen;
                s = e;
            }

            for (int i = 0; i < segCnt; i++)
            {
                if (i > 0) outBuf[outPos++] = (byte)'\n';
                int off = segStageOff[i];
                int len = segLen[i];
                for (int k = 0; k < len; k++)
                {
                    byte b = stageBuf[off + k];
                    outBuf[outPos++] = HexDigits[b >> 4];
                    outBuf[outPos++] = HexDigits[b & 15];
                }
            }
            outBuf[outPos++] = 0x1A;
            return outPos;
        }

        // 2. Single [ocd_]read_memory addr width count
        int rmPrefixLen = 0;
        if (innerLen > OcdReadCmd.Length && MatchAt(buf, innerStart, OcdReadCmd)) rmPrefixLen = OcdReadCmd.Length;
        else if (innerLen > ReadCmd.Length && MatchAt(buf, innerStart, ReadCmd)) rmPrefixLen = ReadCmd.Length;

        if (rmPrefixLen > 0)
        {
            int p = innerStart + rmPrefixLen;
            SkipWs(buf, ref p, innerEnd);
            if (!TryParseULong(buf, ref p, innerEnd, out ulong addr)) return -1;
            SkipWs(buf, ref p, innerEnd);
            if (!TryParseULong(buf, ref p, innerEnd, out ulong width)) return -1;
            SkipWs(buf, ref p, innerEnd);
            if (!TryParseULong(buf, ref p, innerEnd, out ulong count)) return -1;
            SkipWs(buf, ref p, innerEnd);
            if (p != innerEnd) return -1;
            if ((width != 8 && width != 16 && width != 32 && width != 64) || count < 1 || count > 1024) return -1;
            int eb = (int)(width >> 3);
            int byteLen = (int)count * eb;
            if (byteLen > MaxScatterBytes || addr + (ulong)byteLen > 0x100000000UL) return -1;

            var chunk = parent.ReadBusBytes((uint)addr, byteLen);

            Buffer.BlockCopy(EpOkPrefix, 0, outBuf, 0, EpOkPrefix.Length);
            int outPos = EpOkPrefix.Length;
            for (int i = 0; i < (int)count; i++)
            {
                if (i > 0) outBuf[outPos++] = (byte)' ';
                int off = i * eb;
                ulong v = 0;
                for (int b = 0; b < eb; b++) v |= ((ulong)chunk[off + b]) << (b * 8);
                outPos = WriteHexU64(outBuf, outPos, v);
            }
            outBuf[outPos++] = 0x1A;
            return outPos;
        }

        return -1;
    }

    private void HandleTclClient(TcpClient client)
    {
        TcpClient fallback = null;
        NetworkStream fbStream = null;
        byte[] fbBuf = null;
        var inBuf = new byte[65536];
        var outBuf = new byte[16384];
        var segAddr = new uint[MaxScatterSegments];
        var segLen = new int[MaxScatterSegments];
        var segOrder = new int[MaxScatterSegments];
        var stageBuf = new byte[MaxScatterBytes + MaxScatterSegments * CoalesceMaxGap];
        var segStageOff = new int[MaxScatterSegments];
        int filled = 0;

        try
        {
            using (client)
            using (var stream = client.GetStream())
            {
                while (active && parent.running)
                {
                    if (filled == inBuf.Length)
                    {
                        if (inBuf.Length >= 1024 * 1024) break;
                        Array.Resize(ref inBuf, inBuf.Length * 2);
                    }
                    int n = stream.Read(inBuf, filled, inBuf.Length - filled);
                    if (n <= 0) break;
                    filled += n;

                    int scan = 0;
                    while (scan < filled)
                    {
                        int sub = Array.IndexOf(inBuf, (byte)0x1A, scan, filled - scan);
                        if (sub < 0) break;
                        int cmdLen = sub - scan;
                        int fastLen = TryHandleFast(inBuf, scan, cmdLen, outBuf, segAddr, segLen, segOrder, stageBuf, segStageOff);
                        if (fastLen > 0)
                        {
                            stream.Write(outBuf, 0, fastLen);
                        }
                        else
                        {
                            // Cold-path: forward verbatim to the managed OpenOCD command server
                            if (fallback == null)
                            {
                                fallback = new TcpClient();
                                fallback.NoDelay = true;
                                fallback.Connect(IPAddress.Loopback, fallbackPort);
                                fbStream = fallback.GetStream();
                                fbBuf = new byte[16384];
                            }
                            fbStream.Write(inBuf, scan, cmdLen + 1);
                            while (true)
                            {
                                int rn = fbStream.Read(fbBuf, 0, fbBuf.Length);
                                if (rn <= 0) throw new EndOfStreamException();
                                stream.Write(fbBuf, 0, rn);
                                if (Array.IndexOf(fbBuf, (byte)0x1A, 0, rn) >= 0) break;
                            }
                        }
                        scan = sub + 1;
                    }
                    if (scan > 0)
                    {
                        int rem = filled - scan;
                        if (rem > 0) Buffer.BlockCopy(inBuf, scan, inBuf, 0, rem);
                        filled = rem;
                    }
                }
            }
        }
        catch (Exception error)
        {
            if (active && parent.running && error is not EndOfStreamException)
                Console.Error.WriteLine($"[Warn][Tcl] Client: {error.Message}");
        }
        finally
        {
            clients.TryRemove(client, out _);
            fallback?.Close();
        }
    }

    public void Dispose()
    {
        active = false;
        listener?.Stop();
        foreach (var c in clients.Keys)
        {
            c.Close();
        }
        clients.Clear();
    }
}
