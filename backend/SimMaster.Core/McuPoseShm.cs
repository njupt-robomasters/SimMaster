using System.IO.MemoryMappedFiles;
using System.Numerics;
using System.Runtime.InteropServices;

namespace SimMaster.Core;

/// <summary>Name is a leaf in the process temp directory on Unix, a session-local mapping on Windows.</summary>
public sealed record McuPoseShmDescriptor(string Name, int Version, string[] Joints);

/// <summary>Little-endian SMP1. Keep offsets in sync with desktop/src/pose-shm-bridge.cjs.</summary>
[StructLayout(LayoutKind.Explicit, Size = 384)]
public unsafe struct McuPoseSlot
{
    public const int MaxJoints = 32;
    [FieldOffset(0)] public double SimTimeSec;
    [FieldOffset(8)] public long McuTimeUs;
    [FieldOffset(16)] public int RobotId;
    [FieldOffset(20)] public uint Flags; // bit 0: grounded
    [FieldOffset(24)] public Vector3 Position;
    [FieldOffset(36)] public Quaternion Orientation;
    [FieldOffset(52)] public Vector3 LinearVelocity;
    [FieldOffset(64)] public Vector3 AngularVelocity;
    [FieldOffset(76)] public float GimbalYawRad;
    [FieldOffset(80)] public float GimbalPitchRad;
    [FieldOffset(88)] public fixed double Joints[MaxJoints];
}

/// <summary>Single producer, two slots. The world owns the pointer for the whole HIL session.</summary>
public sealed unsafe class McuPoseShm : IDisposable
{
    public const int HeaderBytes = 64;
    public const int Bytes = HeaderBytes + 2 * 384;
    private readonly MemoryMappedFile _mapping;
    private readonly MemoryMappedViewAccessor _view;
    private readonly string? _path;
    private byte* _base;
    private long _sequence;
    public McuPoseShmDescriptor Descriptor { get; }

    public McuPoseShm(string[] joints)
    {
        if (joints.Length > McuPoseSlot.MaxJoints) throw new ArgumentOutOfRangeException(nameof(joints));
        var name = $"simmaster-pose-{Guid.NewGuid():N}";
        Descriptor = new(name, 1, joints);
        if (OperatingSystem.IsWindows())
            _mapping = MemoryMappedFile.CreateNew(name, Bytes);
        else
        {
            _path = Path.Combine(Path.GetTempPath(), name);
            using var file = new FileStream(_path, new FileStreamOptions
            {
                Mode = FileMode.CreateNew, Access = FileAccess.ReadWrite, Share = FileShare.ReadWrite | FileShare.Delete,
                UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite
            });
            try
            {
                file.SetLength(Bytes);
                _mapping = MemoryMappedFile.CreateFromFile(file, null, Bytes, MemoryMappedFileAccess.ReadWrite,
                    HandleInheritability.None, leaveOpen: true);
            }
            catch { File.Delete(_path); throw; }
        }
        try
        {
            _view = _mapping.CreateViewAccessor(0, Bytes);
            _view.SafeMemoryMappedViewHandle.AcquirePointer(ref _base);
            *(uint*)_base = 0x31504d53; // SMP1
            *(int*)(_base + 4) = Descriptor.Version;
            *(int*)(_base + 8) = sizeof(McuPoseSlot);
            *(int*)(_base + 12) = joints.Length;
        }
        catch
        {
            _view?.Dispose();
            _mapping.Dispose();
            if (_path != null) File.Delete(_path);
            throw;
        }
    }

    public void Publish(in McuPoseSlot pose)
    {
        ObjectDisposedException.ThrowIf(_base == null, this);
        long seq = ++_sequence;
        // Announce before touching payload, release after it. Parity identifies the slot.
        Interlocked.Exchange(ref *(int*)(_base + 28), unchecked((int)seq));
        ((McuPoseSlot*)(_base + HeaderBytes))[seq & 1] = pose;
        Volatile.Write(ref *(long*)(_base + 32), seq);
    }

    public void Dispose()
    {
        if (_base == null) return;
        _view.SafeMemoryMappedViewHandle.ReleasePointer();
        _base = null;
        _view.Dispose();
        _mapping.Dispose();
        if (_path != null) File.Delete(_path);
    }
}
