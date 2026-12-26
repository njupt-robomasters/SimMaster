using System.Buffers;
using SimMaster.Core;

namespace SimMaster.Sensors;

public enum CameraProtocol { Uvc, Usb3Vision }

/// <summary>Single-consumer mailbox. The renderer lends its pixels only for the duration of Publish.</summary>
public sealed class CameraStream
{
    private readonly object gate = new();
    private readonly SemaphoreSlim ready = new(0, 1);
    private IndustrialFrame? pending;
    private IndustrialCameraSettings settings = new();
    private bool autoExposure;
    private bool streaming;
    private bool preferRawMjpeg;
    private long sampleStart, lastFrame;
    private int count;
    private double fps;
    public event Action? Changed;
    public bool AutoExposure { get { lock (gate) return autoExposure; } }
    public bool Streaming { get { lock (gate) return streaming; } }
    public bool PreferRawMjpeg { get { lock (gate) return preferRawMjpeg; } }
    public double MeasuredFps { get { lock (gate) return Environment.TickCount64 - lastFrame > 1200 ? 0 : fps; } }

    public IndustrialCameraSettings Settings
    {
        get { lock (gate) return settings; }
        set => Update(_ => value);
    }

    public void Update(Func<IndustrialCameraSettings, IndustrialCameraSettings> edit)
    {
        lock (gate)
        {
            var next = edit(settings);
            if (next == settings) return;
            next.Validate();
            bool sizeChanged = next.Width != settings.Width || next.Height != settings.Height;
            settings = next;
            if (sizeChanged) ClearPending();
        }
        Changed?.Invoke();
    }

    public void SetAutoExposure(bool enabled)
    {
        lock (gate)
        {
            if (autoExposure == enabled) return;
            autoExposure = enabled;
        }
        Changed?.Invoke();
    }

    public void SetStreaming(bool enabled)
    {
        lock (gate)
        {
            if (streaming == enabled) return;
            streaming = enabled;
            ClearPending();
        }
        Changed?.Invoke();
    }

    public void SetPreferRawMjpeg(bool enabled)
    {
        lock (gate)
        {
            if (preferRawMjpeg == enabled) return;
            preferRawMjpeg = enabled;
            if (!enabled && pending is { Bgra.Length: 0, BayerRg8: null or { Length: 0 } })
                ClearPending();
        }
    }

    private void ClearPending()
    {
        if (pending != null) Return(pending);
        pending = null;
        fps = count = 0;
        sampleStart = Environment.TickCount64;
    }

    public void Publish(IndustrialFrame frame)
    {
        lock (gate)
        {
            if (!streaming || frame.Width != settings.Width || frame.Height != settings.Height) return;
            int length = frame.Width * frame.Height * 4;
            if (frame.Bgra.Length < length) throw new ArgumentException("Incomplete BGRA frame", nameof(frame));
            byte[] buffer;
            if (pending is { Bgra.Length: > 0 } prev && prev.Bgra.Length >= length)
            {
                buffer = prev.Bgra;
            }
            else
            {
                if (pending != null) Return(pending);
                buffer = ArrayPool<byte>.Shared.Rent(length);
            }
            frame.Bgra.AsSpan(0, length).CopyTo(buffer);
            pending = frame with { Bgra = buffer };
            RecordPublishedLocked();
        }
    }

    public void PublishMjpeg(int width, int height, long timestampNs, byte[] mjpegBytes)
    {
        if (mjpegBytes.Length == 0) return;
        lock (gate)
        {
            if (!streaming || width != settings.Width || height != settings.Height) return;
            if (pending != null) Return(pending);
            pending = new IndustrialFrame(width, height, timestampNs, [], mjpegBytes);
            RecordPublishedLocked();
        }
    }

    public void PublishBayerRg8(int width, int height, long timestampNs, ReadOnlySpan<byte> bayerBytes)
    {
        int length = checked(width * height);
        if (bayerBytes.Length < length) throw new ArgumentException("Incomplete BayerRG8 frame", nameof(bayerBytes));
        lock (gate)
        {
            if (!streaming || width != settings.Width || height != settings.Height) return;
            byte[] buffer;
            if (pending is { BayerRg8: { Length: > 0 } prevBayer } && prevBayer.Length >= length)
            {
                buffer = prevBayer;
                if (pending.Bgra.Length > 0)
                    ArrayPool<byte>.Shared.Return(pending.Bgra);
            }
            else
            {
                if (pending != null) Return(pending);
                buffer = ArrayPool<byte>.Shared.Rent(length);
            }
            bayerBytes[..length].CopyTo(buffer);
            pending = new IndustrialFrame(width, height, timestampNs, [], null, buffer);
            RecordPublishedLocked();
        }
    }

    private void RecordPublishedLocked()
    {
        if (ready.CurrentCount == 0) ready.Release();
        lastFrame = Environment.TickCount64;
        count++;
        if (lastFrame - sampleStart >= 500)
        {
            fps = count * 1000d / (lastFrame - sampleStart);
            count = 0;
            sampleStart = lastFrame;
        }
    }

    public async ValueTask<IndustrialFrame> ReadAsync(CancellationToken ct)
    {
        while (true)
        {
            await ready.WaitAsync(ct).ConfigureAwait(false);
            lock (gate)
            {
                if (pending == null) continue;
                var frame = pending;
                pending = null;
                return frame;
            }
        }
    }

    public void Return(IndustrialFrame frame)
    {
        if (frame.Bgra.Length > 0)
            ArrayPool<byte>.Shared.Return(frame.Bgra);
        if (frame.BayerRg8 is { Length: > 0 } bayer)
            ArrayPool<byte>.Shared.Return(bayer);
    }
}
