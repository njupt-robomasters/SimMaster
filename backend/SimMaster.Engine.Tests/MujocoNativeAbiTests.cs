using System.Runtime.InteropServices;
using SimMaster.Core;
using SimMaster.Physics;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class MujocoNativeAbiTests
{
    [Fact]
    public void NativeModelAndDataExpose64BitSizesPointersAndMillisecondClock()
    {
        Assert.Equal(8, IntPtr.Size);
        MujocoNative.VerifyAbiVersion();
        var model = MujocoModelBuilder.LoadSingleHil(ArenaMapId.LabFlat, null, null).ModelPtr;
        nint data = 0;
        try
        {
            var nq = MujocoNative.ReadInt64(model, MujocoNative.OffModelNq);
            var nv = MujocoNative.ReadInt64(model, MujocoNative.OffModelNv);
            Assert.Equal(nv + 1, nq); // One free-body quaternion.
            Assert.True(nv > 6);
            Assert.Equal(MujocoModelBuilder.MaxRemoteProxies, MujocoNative.ReadInt64(model, MujocoNative.OffModelNMocap));
            Assert.NotEqual(0, Marshal.ReadIntPtr(model, MujocoNative.OffModelJntQposAdr));
            Assert.NotEqual(0, Marshal.ReadIntPtr(model, MujocoNative.OffModelBodyMass));

            MujocoNative.WriteDouble(model, MujocoNative.OffModelOptTimestep, 0.001);
            data = MujocoNative.mj_makeData(model);
            Assert.NotEqual(0, data);
            var qpos = Marshal.ReadIntPtr(data, MujocoNative.OffDataQpos);
            var qvel = Marshal.ReadIntPtr(data, MujocoNative.OffDataQvel);
            Assert.NotEqual(0, qpos);
            Assert.NotEqual(0, qvel);
            Assert.NotEqual(qpos, qvel);
            Assert.Equal(0, MujocoNative.ReadDouble(data, MujocoNative.OffDataTime));
            for (var i = 0; i < 10; i++) MujocoNative.mj_step(model, data);
            Assert.Equal(0.010, MujocoNative.ReadDouble(data, MujocoNative.OffDataTime), 12);
            Assert.True(double.IsFinite(MujocoNative.ReadDouble(qpos, 2 * sizeof(double))));
            Assert.True(MujocoNative.ReadInt32(data, MujocoNative.OffDataNCon) >= 0);
        }
        finally
        {
            if (data != 0) MujocoNative.mj_deleteData(data);
            MujocoNative.mj_deleteModel(model);
        }
    }
}
