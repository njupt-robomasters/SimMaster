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
    private bool streaming;
    private long sampleStart, lastFrame;
    private int count;
    private double fps;
    public event Action? Changed;
    public bool Streaming { get { lock (gate) return streaming; } }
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
            settings = next;
            ClearPending();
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
            var buffer = pending?.Bgra ?? ArrayPool<byte>.Shared.Rent(length);
            frame.Bgra.AsSpan(0, length).CopyTo(buffer);
            pending = frame with { Bgra = buffer };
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

    public void Return(IndustrialFrame frame) => ArrayPool<byte>.Shared.Return(frame.Bgra);
}
