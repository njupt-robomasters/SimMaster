using SimMaster.Core;

namespace SimMaster.Physics;

public sealed unsafe partial class MujocoArenaPhysicsWorld
{
    private McuPoseShm? _poseWriter;
    private McuPoseSlot _sample;

    public McuPoseShmDescriptor? PoseShm => _poseWriter?.Descriptor;

    public void EnablePoseShm()
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            _poseWriter ??= new McuPoseShm(_syncJointNames);
        }
    }

    private void PublishHardwarePose(double time, long timeUs)
    {
        if (_poseWriter == null) return;
        // mj_step updates the free joint after evaluating xpos/xquat. Read the integrated root.
        var qpos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos);
        var p = qpos + _rootQposAdr;
        var v = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQvel) + _rootDofAdr;
        var axis = ReadSightAxisUnlocked();
        _sample.SimTimeSec = time;
        _sample.McuTimeUs = timeUs;
        _sample.RobotId = (int)ActiveSlot;
        _sample.Flags = _isGrounded ? 1u : 0u;
        _sample.Position = new((float)p[0], (float)p[1], (float)p[2]);
        _sample.Orientation = new((float)p[4], (float)p[5], (float)p[6], (float)p[3]);
        _sample.LinearVelocity = new((float)v[0], (float)v[1], (float)v[2]);
        _sample.AngularVelocity = new((float)v[3], (float)v[4], (float)v[5]);
        _sample.GimbalYawRad = MathF.Atan2(axis.Y, axis.X);
        _sample.GimbalPitchRad = MathF.Asin(Math.Clamp(axis.Z, -1f, 1f));
        for (int i = 0; i < _syncQpos.Length; i++) _sample.Joints[i] = qpos[_syncQpos[i]];
        _poseWriter.Publish(in _sample);
    }
}
