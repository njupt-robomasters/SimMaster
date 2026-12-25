using System.Numerics;
using System.Threading.Channels;
using SimMaster.Core;

namespace SimMaster.Physics;

/// <summary>SI units, Z-up in the sensor frame. Timestamp denotes the first return in a scan.</summary>
public sealed record LidarScan(int Index, long TimestampNs, Vector3[] Points);
public readonly record struct LidarImu(int Index, long TimestampNs, Vector3 AngularVelocity, Vector3 SpecificForce);

public sealed unsafe partial class MujocoArenaPhysicsWorld
{
    private readonly List<LidarStream> _lidars = [];

    public LidarStream OpenLidars(RobotSlotId slot, float noiseStdDevM = 0)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(noiseStdDevM);
        if (!float.IsFinite(noiseStdDevM)) throw new ArgumentOutOfRangeException(nameof(noiseStdDevM));
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (!_activeBySlot.TryGetValue(slot, out var owner) || owner.Package.Lidars.Count == 0)
                throw new InvalidOperationException($"No active lidar mounts on {slot}.");
            MujocoNative.mj_comPos(_model, _data);
            MujocoNative.mj_comVel(_model, _data);
            var mounts = owner.Package.Lidars.Select(m => (BodyId(owner, m.Link), m)).ToArray();
            var bodies = new int[_nbody];
            foreach (var (body, robot) in _bodyIdToBinding) bodies[body] = 1 << robot.PoolIndex;
            var scene = new LidarScene(_model, bodies, 1 << owner.PoolIndex);
            var stream = new LidarStream(slot, mounts, scene, noiseStdDevM, RemoveLidar);
            _lidars.Add(stream);
            CaptureMotion(stream, (long)Math.Round(MujocoNative.ReadDouble(_data, MujocoNative.OffDataTime) * 1e9));
            return stream;
        }
    }

    private void RemoveLidar(LidarStream stream)
    {
        lock (_sync) _lidars.Remove(stream);
    }

    private void CaptureMotion(LidarStream stream, long now)
    {
        double* velocity = stackalloc double[6];
        for (int i = 0; i < stream.Mounts.Length; i++)
        {
            var (body, mount) = stream.Mounts[i];
            var pose = SensorPoseAt(body, mount, now);
            var p = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXpos) + body * 3;
            var offset = pose.Position - new Vector3((float)p[0], (float)p[1], (float)p[2]);
            MujocoNative.mj_objectVelocity(_model, _data, MujocoNative.ObjXBody, body, velocity, 0);
            var angular = new Vector3((float)velocity[0], (float)velocity[1], (float)velocity[2]);
            var linear = new Vector3((float)velocity[3], (float)velocity[4], (float)velocity[5]);
            stream.UpdateMount(i, pose, linear + Vector3.Cross(angular, offset), angular);
        }
    }

    private void SampleLidars(double* qpos)
    {
        long now = (long)Math.Round(MujocoNative.ReadDouble(_data, MujocoNative.OffDataTime) * 1e9);
        int active = 0;
        foreach (var b in _activeBySlot.Values) active |= 1 << b.PoolIndex;
        foreach (var stream in _lidars)
        {
            if (!_activeBySlot.ContainsKey(stream.Slot)) continue;
            CaptureMotion(stream, now);
            stream.Sample(now, new ReadOnlySpan<double>(qpos, (int)_nq), active);
        }
    }
}

/// <summary>Copies a 5 ms motion sample under the solver lock. All ray tests run on a private model.</summary>
public sealed class LidarStream : IDisposable
{
    private const long IntervalNs = 5_000_000;
    // The direct driver's float timestep can be a few ns short of an exact tick.
    private const int ClockToleranceNs = 100;
    private const int PointsPerTick = 1000;
    private const int TicksPerFrame = 20;
    private readonly record struct Snapshot(long TimeNs, double[] Qpos, int Active, SensorPose[] Poses);
    private readonly record struct Motion(SensorPose Pose, Vector3 Velocity, Vector3 Angular);
    private readonly Channel<Snapshot> work = Queue<Snapshot>(80);
    private readonly Channel<LidarImu> imu;
    private readonly Channel<LidarScan> scans;
    private readonly Motion[] previous, current;
    private readonly Vector3[] sampledVelocity;
    private readonly LidarScene scene;
    private readonly Action<LidarStream> remove;
    private readonly Task worker;
    private readonly float noiseStdDevM;
    private long nextNs;
    private int disposed;
    internal RobotSlotId Slot { get; }
    internal (int Body, RobotMount Mount)[] Mounts { get; }
    public IReadOnlyList<RobotMount> Sensors { get; }
    public ChannelReader<LidarImu> Imu => imu.Reader;
    public ChannelReader<LidarScan> Scans => scans.Reader;

    private static Channel<T> Queue<T>(int capacity) => Channel.CreateBounded<T>(new BoundedChannelOptions(capacity)
    {
        SingleWriter = true,
        FullMode = BoundedChannelFullMode.DropOldest
    });

    internal LidarStream(RobotSlotId slot, (int Body, RobotMount Mount)[] mounts, LidarScene scene,
        float noiseStdDevM, Action<LidarStream> remove)
    {
        Slot = slot;
        Mounts = mounts;
        Sensors = mounts.Select(entry => entry.Mount).ToArray();
        this.scene = scene;
        this.noiseStdDevM = noiseStdDevM;
        this.remove = remove;
        imu = Queue<LidarImu>(mounts.Length * 200);
        scans = Queue<LidarScan>(mounts.Length * 3);
        previous = new Motion[mounts.Length];
        current = new Motion[mounts.Length];
        sampledVelocity = new Vector3[mounts.Length];
        worker = Task.Run(ScanAsync);
    }

    internal void UpdateMount(int index, SensorPose pose, Vector3 velocity, Vector3 angular)
    {
        previous[index] = current[index];
        current[index] = new(pose, velocity, angular);
        if (nextNs == 0) sampledVelocity[index] = velocity;
        if (nextNs == 0 && index == Mounts.Length - 1) nextNs = pose.TimestampNs + IntervalNs;
    }

    internal void Sample(long now, ReadOnlySpan<double> qpos, int active)
    {
        long before = previous[0].Pose.TimestampNs;
        if (now - before > IntervalNs)
        {
            // The seat was absent. Resume on a fresh tick without integrating
            // a teleport or the previous driver's velocity into the IMU.
            for (int i = 0; i < current.Length; i++) sampledVelocity[i] = current[i].Velocity;
            nextNs = now + IntervalNs;
            return;
        }
        if (now + ClockToleranceNs < nextNs || now <= before) return;
        var amount = Math.Clamp((float)(nextNs - before) / (now - before), 0, 1);
        var poses = new SensorPose[Mounts.Length];
        for (int i = 0; i < Mounts.Length; i++)
        {
            var a = previous[i];
            var b = current[i];
            poses[i] = new(Vector3.Lerp(a.Pose.Position, b.Pose.Position, amount),
                Quaternion.Slerp(a.Pose.Orientation, b.Pose.Orientation, amount), nextNs);
            var local = Quaternion.Conjugate(poses[i].Orientation);
            var velocity = Vector3.Lerp(a.Velocity, b.Velocity, amount);
            var angular = Vector3.Lerp(a.Angular, b.Angular, amount);
            var force = (velocity - sampledVelocity[i]) * 200 + Vector3.UnitZ * 9.81f;
            sampledVelocity[i] = velocity;
            imu.Writer.TryWrite(new(i, nextNs, Vector3.Transform(angular, local), Vector3.Transform(force, local)));
        }
        work.Writer.TryWrite(new(nextNs, qpos.ToArray(), active, poses));
        nextNs += IntervalNs;
    }

    private async Task ScanAsync()
    {
        var buffers = new Vector3[Mounts.Length][];
        int tick = 0;
        long first = 0;
        var random = new Random(360);
        Exception? error = null;
        try
        {
            await foreach (var sample in work.Reader.ReadAllAsync().ConfigureAwait(false))
            {
                if (Volatile.Read(ref disposed) != 0) break;
                if (sample.TimeNs != first + tick * IntervalNs) tick = 0;
                if (tick == 0) first = sample.TimeNs;
                scene.Update(sample.Qpos, sample.Active);
                for (int i = 0; i < Mounts.Length; i++)
                {
                    if (tick == 0) buffers[i] = new Vector3[PointsPerTick * TicksPerFrame];
                    ScanTick(buffers[i], tick, sample.Poses[i], random);
                    if (tick + 1 == TicksPerFrame) scans.Writer.TryWrite(new(i, first, buffers[i]));
                }
                tick = (tick + 1) % TicksPerFrame;
            }
        }
        catch (Exception ex)
        {
            error = ex;
            System.Diagnostics.Trace.TraceError($"Lidar scan failed for {Slot}: {ex}");
        }
        finally
        {
            scene.Dispose();
            scans.Writer.TryComplete(error);
        }
    }

    private void ScanTick(Vector3[] buffer, int tick, SensorPose pose, Random random)
    {
        const double pitchSpan = 29.5 * Math.PI / 180;
        double t0 = pose.TimestampNs * 1e-9;
        for (int j = 0; j < PointsPerTick; j++)
        {
            double time = t0 + j * .000005;
            // The two incommensurate rotor phases form a non-repeating rosette.
            var (petal, sweep) = Math.SinCos(Math.Tau * 10 * Math.Sqrt(881) * time);
            var (sinAz, cosAz) = Math.SinCos(Math.Tau * 30 * time + .3 * sweep);
            var (sinEl, cosEl) = Math.SinCos(Math.PI / 8 + pitchSpan * petal);
            var dir = new Vector3((float)(cosEl * cosAz), (float)(cosEl * sinAz), (float)sinEl);
            var range = scene.Trace(pose.Position, Vector3.Transform(dir, pose.Orientation));
            if (range <= 0) continue; // Keep an empty return to preserve the firing time.
            if (noiseStdDevM > 0)
                range += noiseStdDevM * (float)(Math.Sqrt(-2 * Math.Log(1 - random.NextDouble())) * Math.Cos(Math.Tau * random.NextDouble()));
            buffer[tick * PointsPerTick + j] = dir * Math.Max(0, range);
        }
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref disposed, 1) != 0) return;
        remove(this);
        imu.Writer.TryComplete();
        work.Writer.TryComplete();
        worker.GetAwaiter().GetResult();
    }
}
