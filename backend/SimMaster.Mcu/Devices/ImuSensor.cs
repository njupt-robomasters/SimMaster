using System.Numerics;
using SimMaster.Core;
using SimMaster.Physics;

namespace SimMaster.Mcu;

internal sealed class ImuSensor
{
    private readonly BoardBinding board;
    private readonly Quaternion mount;
    private readonly Vector3 bias;
    private readonly Random random = new(88);
    private Vector3? velocity;
    private Vector3 filteredForce;
    private const float SamplingHz = 1000;
    private const float Gravity = 9.81f;
    private const float FullScale = 6 * 9.8f; // ±6 g range configured on the BMI088
    private static readonly float Response = 1 - MathF.Exp(-2 * MathF.PI * 100 / SamplingHz);

    public ImuSensor(BoardBinding board)
    {
        this.board = board;
        var rpy = board.LocalPose.RpyDeg;
        const float rad = MathF.PI / 180;
        mount = Quaternion.CreateFromAxisAngle(Vector3.UnitZ, rad * rpy[2])
            * Quaternion.CreateFromAxisAngle(Vector3.UnitY, rad * rpy[1])
            * Quaternion.CreateFromAxisAngle(Vector3.UnitX, rad * rpy[0]);
        bias = new Vector3(board.Imu.GyroBiasRadS);
    }

    public BoardImu Read(MujocoArenaPhysicsWorld world, RobotSlotId slot)
    {
        var motion = world.ReadLinkMotion(slot, board.MountLink);
        var local = Quaternion.Conjugate(motion.Orientation * mount);
        // The average acceleration over the last solver interval includes the
        // contact impulse. Calibrate the whole specific force so free fall reads zero.
        var acceleration = (motion.Velocity - (velocity ?? motion.Velocity)) * SamplingHz;
        acceleration.Z += Gravity;
        var force = Vector3.Transform(acceleration, local) * (board.Imu.GravityMps2 / Gravity);
        // Saturate in the sensor axes before the 100 Hz low-pass. A sub-millisecond
        // landing impact must not wind up the filter beyond the measurement range.
        force = Vector3.Clamp(force, new(-FullScale), new(FullScale));
        filteredForce = velocity.HasValue ? Vector3.Lerp(filteredForce, force, Response) : force;
        velocity = motion.Velocity;
        // BMI088 noise densities at the default 100 Hz sensor bandwidth.
        return new(board.BoardId, filteredForce + Noise(.0172f),
            Vector3.Transform(motion.AngularVelocity, local) + bias + Noise(.00244f));
    }

    private Vector3 Noise(float sigma)
    {
        float Sample() => (random.NextSingle() + random.NextSingle() + random.NextSingle() - 1.5f) * 2 * sigma;
        return new(Sample(), Sample(), Sample());
    }
}
