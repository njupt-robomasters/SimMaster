using System.Numerics;
using System.Runtime.CompilerServices;
using static SimMaster.Physics.MujocoNative;

namespace SimMaster.Physics;

/// <summary>Static and dynamic bounding volume hierarchies over the compiled collision scene.</summary>
internal sealed unsafe class LidarScene : IDisposable
{
    private const int Plane = 0, Mesh = 7;
    private const int EnableSleep = 1 << 4;
    private readonly nint model, data;
    private readonly int* type;
    private readonly double* positions;
    private readonly double* rotations;
    private readonly double* size;
    private readonly double* bounds;
    private readonly Bvh terrain;
    private readonly Bvh dynamic;
    private readonly List<(int Geom, int Body, int Owner)> moving = [];
    private readonly List<int> planes = [];

    public LidarScene(nint source, int[] owners, int exclude)
    {
        model = mj_copyModel(0, source);
        if (model == 0) throw new InvalidOperationException("Unable to copy the MuJoCo model for lidar.");
        try
        {
            // The worker restores only joint positions, never the solver's sleeping state.
            *(int*)((byte*)model + OffModelEnableFlags) &= ~EnableSleep;
            data = mj_makeData(model);
            if (data == 0) throw new InvalidOperationException("Unable to allocate lidar kinematics.");
            mj_kinematics(model, data);
            type = ReadInt32Ptr(model, OffModelGeomType);
            size = ReadDoublePtr(model, OffModelGeomSize);
            bounds = ReadDoublePtr(model, OffModelGeomAabb);
            positions = ReadDoublePtr(data, OffDataGeomXpos);
            rotations = ReadDoublePtr(data, OffDataGeomXmat);
            int count = (int)ReadInt64(model, OffModelNGeom);
            var bodyIds = ReadInt32Ptr(model, OffModelGeomBodyId);
            var groups = ReadInt32Ptr(model, OffModelGeomGroup);
            terrain = new Bvh(count);
            for (int g = 0; g < count; g++)
            {
                int body = bodyIds[g];
                if (owners[body] == exclude || groups[g] == 4) continue;
                if (body != 0) moving.Add((g, body, owners[body]));
                else
                {
                    UpdatePose(g, body);
                    if (type[g] == Plane) planes.Add(g);
                    else terrain.Add(BoundsOf(g));
                }
            }
            dynamic = new Bvh(moving.Count);
            terrain.Build();
        }
        catch
        {
            Dispose();
            throw;
        }
    }

    internal void Update(double[] qpos, int active)
    {
        qpos.CopyTo(new Span<double>(ReadDoublePtr(data, OffDataQpos), qpos.Length));
        mj_kinematics(model, data);
        dynamic.Clear();
        foreach (var (g, body, owner) in moving)
        {
            if (owner != 0 && (active & owner) == 0) continue;
            UpdatePose(g, body);
            dynamic.Add(BoundsOf(g));
        }
        dynamic.Build();
    }

    private void UpdatePose(int g, int body) => mj_local2Global(data, positions + 3 * g, rotations + 9 * g,
        ReadDoublePtr(model, OffModelGeomPos) + 3 * g, ReadDoublePtr(model, OffModelGeomQuat) + 4 * g, body, 0);

    private Box BoundsOf(int geom)
    {
        double* a = bounds + 6 * geom;
        double* p = positions + 3 * geom;
        double* r = rotations + 9 * geom;
        Vector3 lo = default, hi = default;
        for (int i = 0; i < 3; i++, r += 3)
        {
            double center = p[i] + r[0] * a[0] + r[1] * a[1] + r[2] * a[2];
            double extent = Math.Abs(r[0]) * a[3] + Math.Abs(r[1]) * a[4] + Math.Abs(r[2]) * a[5] + .00001;
            lo[i] = (float)(center - extent);
            hi[i] = (float)(center + extent);
        }
        return new(lo, hi, geom);
    }

    internal float Trace(Vector3 origin, Vector3 direction)
    {
        double* point = stackalloc double[] { origin.X, origin.Y, origin.Z };
        double* ray = stackalloc double[] { direction.X, direction.Y, direction.Z };
        var inverse = Vector3.One / direction;
        const float limit = 70;
        float distance = limit;
        foreach (var geom in planes) Intersect(geom, point, ray, ref distance);
        dynamic.Trace(this, origin, inverse, point, ray, ref distance);
        terrain.Trace(this, origin, inverse, point, ray, ref distance);
        return distance < limit ? distance : 0;
    }

    private void Intersect(int g, double* origin, double* ray, ref float closest)
    {
        double distance = type[g] == Mesh ? mj_rayMesh(model, data, g, origin, ray, null) :
            mju_rayGeom(positions + 3 * g, rotations + 9 * g, size + 3 * g, origin, ray, type[g], null);
        if (distance > .01 && distance < closest) closest = (float)distance;
    }

    private readonly record struct Box(Vector3 Min, Vector3 Max, int Id)
    {
        [MethodImpl(MethodImplOptions.AggressiveInlining)]
        public bool Hit(Vector3 origin, Vector3 inverse, float limit)
        {
            var corners0 = (Min - origin) * inverse;
            var corners1 = (Max - origin) * inverse;
            var near = Vector3.Min(corners0, corners1);
            var far = Vector3.Max(corners0, corners1);
            var start = MathF.Max(near.X, MathF.Max(near.Y, near.Z));
            var end = MathF.Min(far.X, MathF.Min(far.Y, far.Z));
            return end >= 0 && end >= start && start <= limit;
        }
    }

    // Nodes are in depth-first order. A missed box skips its entire subtree
    // by jumping to the first following node, so rays need no traversal stack.
    private sealed class Bvh(int capacity)
    {
        private sealed class AxisComparer(int axis) : IComparer<Box>
        {
            public int Compare(Box a, Box b) =>
                (a.Min[axis] + a.Max[axis]).CompareTo(b.Min[axis] + b.Max[axis]);
        }

        private static readonly AxisComparer[] Order = [new(0), new(1), new(2)];
        private readonly Box[] leaves = new Box[capacity];
        private readonly Box[] nodes = new Box[2 * capacity];
        private int count, used;
        public void Clear() => count = 0;
        public void Add(Box leaf) => leaves[count++] = leaf;

        public void Build()
        {
            used = 0;
            if (count != 0) Split(0, count);
        }

        private void Split(int first, int n)
        {
            int root = used++;
            if (n == 1)
            {
                nodes[root] = leaves[first];
                return;
            }
            var min = leaves[first].Min;
            var max = leaves[first].Max;
            for (int i = first + 1; i < first + n; i++)
            {
                min = Vector3.Min(min, leaves[i].Min);
                max = Vector3.Max(max, leaves[i].Max);
            }
            var span = max - min;
            int axis = span.Y > span.X ? 1 : 0;
            if (span.Z > span[axis]) axis = 2;
            Array.Sort(leaves, first, n, Order[axis]);
            Split(first, n / 2);
            Split(first + n / 2, n - n / 2);
            nodes[root] = new(min, max, -used);
        }

        public void Trace(LidarScene scene, Vector3 origin, Vector3 inverse, double* point, double* ray, ref float distance)
        {
            int i = 0;
            while (i < used)
            {
                ref readonly var node = ref nodes[i++];
                if (!node.Hit(origin, inverse, distance))
                {
                    if (node.Id < 0) i = -node.Id;
                    continue;
                }
                if (node.Id >= 0) scene.Intersect(node.Id, point, ray, ref distance);
            }
        }
    }

    public void Dispose()
    {
        if (data != 0) mj_deleteData(data);
        mj_deleteModel(model);
    }
}
