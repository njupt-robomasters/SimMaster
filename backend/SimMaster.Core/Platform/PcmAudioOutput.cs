using System.Runtime.InteropServices;

namespace SimMaster.Core.Platform;

[StructLayout(LayoutKind.Sequential, Pack = 1)]
public struct PcmFormat
{
    public ushort wFormatTag;
    public ushort nChannels;
    public uint nSamplesPerSec;
    public uint nAvgBytesPerSec;
    public ushort nBlockAlign;
    public ushort wBitsPerSample;
    public ushort cbSize;
}

public interface IPcmAudioSource : IDisposable
{
    PcmFormat Format { get; }
    long DurationMilliseconds { get; }
    int ReadPcmBytes(byte[] buffer, int maxBytes);
    void SeekMilliseconds(long milliseconds);
    void Rewind();
}

public interface IQueuedAudioSource : IPcmAudioSource
{
    long QueuedMs { set; }
}

/// <summary>Platform playback for decoded, interleaved PCM. Sources own timing and decoding.</summary>
public sealed class PcmAudioOutput(RollingLogger logger)
{
    private readonly RollingLogger _logger = logger;
    private readonly object _gate = new();
    private IntPtr _waveOut;
    public static bool Supported => OperatingSystem.IsWindows() || OperatingSystem.IsLinux();

    public void Play(IPcmAudioSource source, bool loop, Func<float> gain, CancellationToken ct)
    {
        if (OperatingSystem.IsWindows()) PlaySourceWindows(source, loop, gain, ct);
        else if (OperatingSystem.IsLinux()) PlaySourceLinuxPulse(source, loop, gain, ct);
    }

    public void Stop()
    {
        lock (_gate)
        {
            if (_waveOut != IntPtr.Zero && waveOutReset(_waveOut) != 0)
                _logger.Warn("AUDIO", "waveOutReset failed.");
        }
    }

    public void SetVolume(float gain)
    {
        // Digital gain is applied to the samples. Only absolute mute needs a hardware update.
        lock (_gate)
        {
            if (_waveOut != IntPtr.Zero && waveOutSetVolume(_waveOut, gain <= 0.0005f ? 0u : uint.MaxValue) != 0)
                _logger.Warn("AUDIO", "waveOutSetVolume failed.");
        }
    }

    private const int CALLBACK_NULL = 0;
    private const uint WAVE_MAPPER = 0xFFFFFFFF;
    private const uint WHDR_DONE = 0x00000001;

    // PulseAudio Simple API constants (Linux / WSLg native audio)
    private const int PA_STREAM_PLAYBACK = 1;
    private const int PA_SAMPLE_U8 = 0;
    private const int PA_SAMPLE_S16LE = 3;

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    private struct WAVEHDR
    {
        public IntPtr lpData;
        public uint dwBufferLength;
        public uint dwBytesRecorded;
        public IntPtr dwUser;
        public uint dwFlags;
        public uint dwLoops;
        public IntPtr lpNext;
        public IntPtr reserved;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PaSampleSpec
    {
        public int Format;
        public uint Rate;
        public byte Channels;
    }

    [DllImport("winmm.dll")]
    private static extern int waveOutOpen(out IntPtr hWaveOut, uint uDeviceID, ref PcmFormat lpFormat, IntPtr dwCallback, IntPtr dwInstance, int fdwOpen);
    [DllImport("winmm.dll")]
    private static extern int waveOutPrepareHeader(IntPtr hWaveOut, IntPtr lpWaveOutHdr, int uSize);
    [DllImport("winmm.dll")]
    private static extern int waveOutUnprepareHeader(IntPtr hWaveOut, IntPtr lpWaveOutHdr, int uSize);
    [DllImport("winmm.dll")]
    private static extern int waveOutWrite(IntPtr hWaveOut, IntPtr lpWaveOutHdr, int uSize);
    [DllImport("winmm.dll")]
    private static extern int waveOutReset(IntPtr hWaveOut);
    [DllImport("winmm.dll")]
    private static extern int waveOutClose(IntPtr hWaveOut);
    [DllImport("winmm.dll")]
    private static extern int waveOutSetVolume(IntPtr hWaveOut, uint dwVolume);

    [DllImport("libpulse-simple.so.0")]
    private static extern IntPtr pa_simple_new(
        IntPtr server,
        [MarshalAs(UnmanagedType.LPUTF8Str)] string name,
        int dir,
        IntPtr dev,
        [MarshalAs(UnmanagedType.LPUTF8Str)] string streamName,
        ref PaSampleSpec ss,
        IntPtr map,
        IntPtr attr,
        out int error);

    [DllImport("libpulse-simple.so.0")]
    private static extern ulong pa_simple_get_latency(IntPtr stream, out int error);

    [DllImport("libpulse-simple.so.0")]
    private static extern int pa_simple_write(IntPtr s, byte[] data, nuint bytes, out int error);

    [DllImport("libpulse-simple.so.0")]
    private static extern int pa_simple_drain(IntPtr s, out int error);

    [DllImport("libpulse-simple.so.0")]
    private static extern void pa_simple_free(IntPtr s);

    private void PlaySourceLinuxPulse(IPcmAudioSource source, bool loop, Func<float> gain, CancellationToken ct)
    {
        IntPtr pa = IntPtr.Zero;
        const int chunkBytes = 8192;
        var managedBuf = new byte[chunkBytes];
        var fmt = source.Format;

        try
        {
            if (ct.IsCancellationRequested) return;
            var spec = new PaSampleSpec
            {
                Format = fmt.wBitsPerSample == 8 ? PA_SAMPLE_U8 : PA_SAMPLE_S16LE,
                Rate = fmt.nSamplesPerSec,
                Channels = (byte)Math.Clamp((int)fmt.nChannels, 1, 2)
            };

            pa = pa_simple_new(IntPtr.Zero, "SimMaster", PA_STREAM_PLAYBACK, IntPtr.Zero, "Arena Audio", ref spec, IntPtr.Zero, IntPtr.Zero, out _);
            if (pa == IntPtr.Zero)
            {
                _logger.Warn("AUDIO", "PulseAudio stream unavailable; continuing silently on Linux.");
                return;
            }

            while (!ct.IsCancellationRequested)
            {
                if (source is IQueuedAudioSource synced)
                {
                    var latency = pa_simple_get_latency(pa, out _);
                    synced.QueuedMs = latency != ulong.MaxValue ? (long)(latency / 1000) : 0;
                }
                var read = source.ReadPcmBytes(managedBuf, chunkBytes);
                if (read <= 0)
                {
                    if (loop)
                    {
                        source.Rewind();
                        read = source.ReadPcmBytes(managedBuf, chunkBytes);
                    }
                    if (read <= 0)
                    {
                        pa_simple_drain(pa, out _);
                        break;
                    }
                }

                ApplySoftwareGain(managedBuf, read, fmt.wBitsPerSample, gain());
                if (pa_simple_write(pa, managedBuf, (nuint)read, out var error) < 0)
                {
                    _logger.Warn("AUDIO", $"PulseAudio write failed: {error}.");
                    break;
                }
            }
        }
        catch (DllNotFoundException)
        {
            _logger.Warn("AUDIO", "libpulse-simple.so.0 not installed; continuing silently on Linux.");
        }
        catch (Exception ex)
        {
            _logger.Warn("AUDIO", $"Linux PulseAudio playback ended: {ex.Message}");
        }
        finally
        {
            if (pa != IntPtr.Zero)
            {
                pa_simple_free(pa);
            }
        }
    }

    private void PlaySourceWindows(IPcmAudioSource source, bool loop, Func<float> gain, CancellationToken ct)
    {
        IntPtr hWaveOut = IntPtr.Zero;
        const int bufferCount = 3;
        const int chunkBytes = 16384;
        var hdrSize = Marshal.SizeOf<WAVEHDR>();
        var dataPtrs = new IntPtr[bufferCount];
        var hdrPtrs = new IntPtr[bufferCount];
        var managedBuf = new byte[chunkBytes];
        var fmt = source.Format;

        try
        {
            if (ct.IsCancellationRequested) return;
            if (waveOutOpen(out hWaveOut, WAVE_MAPPER, ref fmt, IntPtr.Zero, IntPtr.Zero, CALLBACK_NULL) != 0)
            {
                _logger.Warn("AUDIO", "waveOutOpen failed; continuing silently.");
                return;
            }

            lock (_gate)
            {
                if (ct.IsCancellationRequested) return;
                _waveOut = hWaveOut;
                SetVolume(gain());
            }

            for (var i = 0; i < bufferCount; i++)
            {
                dataPtrs[i] = Marshal.AllocHGlobal(chunkBytes);
                hdrPtrs[i] = Marshal.AllocHGlobal(hdrSize);
                var hdr = new WAVEHDR
                {
                    lpData = dataPtrs[i],
                    dwBufferLength = chunkBytes,
                    dwFlags = WHDR_DONE
                };
                Marshal.StructureToPtr(hdr, hdrPtrs[i], false);
            }

            var eofReached = false;
            while (!ct.IsCancellationRequested)
            {
                var queuedAny = false;
                var anyPlaying = false;
                for (var i = 0; i < bufferCount && !ct.IsCancellationRequested; i++)
                {
                    var hdr = Marshal.PtrToStructure<WAVEHDR>(hdrPtrs[i]);
                    if ((hdr.dwFlags & WHDR_DONE) == 0)
                    {
                        anyPlaying = true;
                        continue;
                    }

                    waveOutUnprepareHeader(hWaveOut, hdrPtrs[i], hdrSize);
                    if (eofReached) continue;

                    if (source is IQueuedAudioSource synced)
                    {
                        long queued = 0;
                        foreach (var ptr in hdrPtrs)
                        {
                            var pending = Marshal.PtrToStructure<WAVEHDR>(ptr);
                            if ((pending.dwFlags & WHDR_DONE) == 0) queued += pending.dwBufferLength;
                        }
                        synced.QueuedMs = queued * 1000 / fmt.nAvgBytesPerSec;
                    }
                    var read = source.ReadPcmBytes(managedBuf, chunkBytes);
                    if (read <= 0)
                    {
                        if (loop)
                        {
                            source.Rewind();
                            read = source.ReadPcmBytes(managedBuf, chunkBytes);
                        }
                        if (read <= 0)
                        {
                            eofReached = true;
                            continue;
                        }
                    }

                    ApplySoftwareGain(managedBuf, read, fmt.wBitsPerSample, gain());
                    Marshal.Copy(managedBuf, 0, dataPtrs[i], read);

                    hdr.lpData = dataPtrs[i];
                    hdr.dwBufferLength = (uint)read;
                    hdr.dwFlags = 0;
                    Marshal.StructureToPtr(hdr, hdrPtrs[i], false);

                    if (waveOutPrepareHeader(hWaveOut, hdrPtrs[i], hdrSize) != 0 ||
                        waveOutWrite(hWaveOut, hdrPtrs[i], hdrSize) != 0)
                        throw new IOException("waveOut buffer submission failed.");
                    queuedAny = true;
                    anyPlaying = true;
                }

                if (eofReached && !anyPlaying) break;
                Thread.Sleep(queuedAny ? 15 : 25);
            }
        }
        catch (Exception ex)
        {
            _logger.Warn("AUDIO", $"Audio playback ended: {ex.Message}");
        }
        finally
        {
            if (hWaveOut != IntPtr.Zero)
            {
                // Retire the handle before cleanup so concurrent cue changes cannot adjust a closed device.
                lock (_gate)
                {
                    if (_waveOut == hWaveOut) _waveOut = IntPtr.Zero;
                }
                waveOutReset(hWaveOut);
                for (var i = 0; i < bufferCount; i++)
                {
                    if (hdrPtrs[i] != IntPtr.Zero)
                    {
                        waveOutUnprepareHeader(hWaveOut, hdrPtrs[i], hdrSize);
                    }
                }
                waveOutClose(hWaveOut);
            }

            for (var i = 0; i < bufferCount; i++)
            {
                if (hdrPtrs[i] != IntPtr.Zero) Marshal.FreeHGlobal(hdrPtrs[i]);
                if (dataPtrs[i] != IntPtr.Zero) Marshal.FreeHGlobal(dataPtrs[i]);
            }
        }
    }

    private static void ApplySoftwareGain(byte[] buf, int byteCount, ushort bitsPerSample, float gain)
    {
        if (gain <= 0.0005f)
        {
            if (bitsPerSample == 8) Array.Fill<byte>(buf, 0x80, 0, byteCount);
            else Array.Clear(buf, 0, byteCount);
            return;
        }
        if (bitsPerSample == 16 && gain < 0.999f)
        {
            for (var i = 0; i + 1 < byteCount; i += 2)
            {
                var sample = (short)(buf[i] | (buf[i + 1] << 8));
                var scaled = (short)Math.Clamp((int)MathF.Round(sample * gain), short.MinValue, short.MaxValue);
                buf[i] = (byte)(scaled & 0xFF);
                buf[i + 1] = (byte)((scaled >> 8) & 0xFF);
            }
        }
        else if (bitsPerSample == 8 && gain < 0.999f)
        {
            for (var i = 0; i < byteCount; i++)
            {
                var centered = buf[i] - 128;
                buf[i] = (byte)Math.Clamp(128 + (int)MathF.Round(centered * gain), 0, 255);
            }
        }
    }
}
