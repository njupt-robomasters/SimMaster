using System.Numerics;

namespace SimMaster.Core;

/// <summary>User selection state for 3D viewport sensor &amp; motor mount indicators (default off = zero overhead).</summary>
public sealed record DebugIndicatorOptions(
    bool Enabled = false,
    bool ShowCamera = false,
    bool ShowLidar = false,
    bool ShowMotors = false,
    string? FocusedMotorName = null)
{
    public static DebugIndicatorOptions Off { get; } = new();
    public bool AnyActive => Enabled && (ShowCamera || ShowLidar || ShowMotors);
}

/// <summary>Projected 2D badge metadata rendered on top of the main viewport.</summary>
public sealed record DebugIndicatorLabel(
    Vector3 WorldPosGltf,
    string Text,
    uint ArgbColor,
    bool Highlighted,
    string Category);

/// <summary>Manifest-driven motor/actuator world pose in MuJoCo Z-up coordinates.</summary>
public sealed record MotorMountPose(
    string Name,
    string MotorType,
    string CanBus,
    int CanId,
    string JointName,
    string DrivenLinkName,
    string PowerPort,
    Vector3 AnchorMj,
    Vector3 AxisMj,
    Vector3 LinkPosMj,
    bool InvertDir);

/// <summary>Packed GPU line segments (12 floats each) plus screen-projected labels for one frame.</summary>
public sealed record DebugIndicatorFrame(
    float[] PackedSegments,
    IReadOnlyList<DebugIndicatorLabel> Labels)
{
    public const int FloatsPerSegment = 12;
    public const int MaxSegments = 4096;
    public static DebugIndicatorFrame Empty { get; } = new([], []);
    public int SegmentCount => PackedSegments.Length / FloatsPerSegment;
}

/// <summary>
/// Builds manifest-driven 3D visualization primitives in glTF Y-up space for industrial cameras,
/// MID-360 lidars, and ECU motors/driven links. Contains zero robot-ID or board-name branching.
/// </summary>
public static class Debug3dIndicatorBuilder
{
    public const float StyleSolid = 0f;
    public const float StyleDashed = 1f;
    public const float StyleNode = 2f;

    public static Vector3 ToGltf(Vector3 mj) => new(mj.X, mj.Z, -mj.Y);

    public sealed class Builder
    {
        private readonly List<float> segments = new(256 * DebugIndicatorFrame.FloatsPerSegment);
        private readonly List<DebugIndicatorLabel> labels = new(24);

        public void AddSegmentGltf(Vector3 a, Vector3 b, float r, float g, float bl, float alpha, float widthPx, float style = StyleSolid)
        {
            if (segments.Count / DebugIndicatorFrame.FloatsPerSegment >= DebugIndicatorFrame.MaxSegments) return;
            segments.Add(a.X); segments.Add(a.Y); segments.Add(a.Z);
            segments.Add(b.X); segments.Add(b.Y); segments.Add(b.Z);
            segments.Add(r); segments.Add(g); segments.Add(bl); segments.Add(alpha);
            segments.Add(widthPx);
            segments.Add(style);
        }

        public void AddNodeGltf(Vector3 p, float r, float g, float bl, float alpha, float radiusPx) =>
            AddSegmentGltf(p, p, r, g, bl, alpha, radiusPx, StyleNode);

        public void AddCamera(Vector3 eyeMj, Quaternion orientationMj, float fovDeg, int width, int height, string label)
        {
            var fwd = Vector3.Normalize(Vector3.Transform(Vector3.UnitX, orientationMj));
            var up = Vector3.Normalize(Vector3.Transform(Vector3.UnitZ, orientationMj));
            var right = Vector3.Normalize(Vector3.Transform(-Vector3.UnitY, orientationMj));

            const float cr = 0.24f, cg = 0.92f, cb = 1.00f;
            var eyeG = ToGltf(eyeMj);
            AddNodeGltf(eyeG, cr, cg, cb, 0.98f, 6.5f);

            // Optical axis arrow + barbs
            var tipMj = eyeMj + fwd * 0.22f;
            AddSegmentGltf(eyeG, ToGltf(tipMj), cr, cg, cb, 0.96f, 2.6f, StyleSolid);
            AddArrowBarbs(tipMj, fwd, up, right, 0.032f, cr, cg, cb, 0.96f, 2.2f);

            // Small up-orientation notch on optical axis
            var notchBase = eyeMj + fwd * 0.11f;
            AddSegmentGltf(ToGltf(notchBase), ToGltf(notchBase + up * 0.042f), 0.70f, 0.97f, 1.0f, 0.85f, 1.8f, StyleSolid);

            // Accurate frustum wireframe from vertical FOV and camera aspect ratio
            float aspect = Math.Clamp(width / (float)Math.Max(1, height), 0.35f, 3.0f);
            float tanHalfV = MathF.Tan(Math.Clamp(fovDeg, 20f, 120f) * (MathF.PI / 360f));
            float tanHalfH = tanHalfV * aspect;

            void AddFrameRect(float dist, float alpha, float wPx)
            {
                float hh = dist * tanHalfV;
                float hw = dist * tanHalfH;
                var c = eyeMj + fwd * dist;
                var tl = ToGltf(c + up * hh - right * hw);
                var tr = ToGltf(c + up * hh + right * hw);
                var br = ToGltf(c - up * hh + right * hw);
                var bl = ToGltf(c - up * hh - right * hw);
                AddSegmentGltf(tl, tr, cr, cg, cb, alpha, wPx, StyleSolid);
                AddSegmentGltf(tr, br, cr, cg, cb, alpha, wPx, StyleSolid);
                AddSegmentGltf(br, bl, cr, cg, cb, alpha, wPx, StyleSolid);
                AddSegmentGltf(bl, tl, cr, cg, cb, alpha, wPx, StyleSolid);
            }

            const float farDist = 0.32f;
            float farH = farDist * tanHalfV;
            float farW = farDist * tanHalfH;
            var farCenter = eyeMj + fwd * farDist;
            Vector3[] corners =
            [
                ToGltf(farCenter + up * farH - right * farW),
                ToGltf(farCenter + up * farH + right * farW),
                ToGltf(farCenter - up * farH + right * farW),
                ToGltf(farCenter - up * farH - right * farW)
            ];
            foreach (var corner in corners)
                AddSegmentGltf(eyeG, corner, cr, cg, cb, 0.65f, 1.6f, StyleSolid);
            AddFrameRect(0.09f, 0.50f, 1.4f);
            AddFrameRect(farDist, 0.84f, 1.9f);

            labels.Add(new DebugIndicatorLabel(ToGltf(eyeMj + up * 0.065f), label, 0xFF3CEBFFu, true, "camera"));
        }

        public void AddLidar(Vector3 eyeMj, Quaternion orientationMj, string label, float minElevDeg = -7f, float maxElevDeg = 52f)
        {
            var xAxis = Vector3.Normalize(Vector3.Transform(Vector3.UnitX, orientationMj));
            var yAxis = Vector3.Normalize(Vector3.Transform(Vector3.UnitY, orientationMj));
            var zAxis = Vector3.Normalize(Vector3.Transform(Vector3.UnitZ, orientationMj));

            const float ar = 1.00f, ag = 0.74f, ab = 0.28f; // amber dome center & tilt axis
            const float tr = 0.18f, tg = 0.90f, tb = 0.76f; // teal 360° scan ring

            var eyeG = ToGltf(eyeMj);
            AddNodeGltf(eyeG, ar, ag, ab, 0.98f, 7.0f);

            // Dome normal (+Z) arrow clearly showing tilted mounting angle (e.g. 15° side tilt on yaw1_link)
            var zTip = eyeMj + zAxis * 0.16f;
            AddSegmentGltf(eyeG, ToGltf(zTip), ar, ag, ab, 0.96f, 2.6f, StyleSolid);
            AddArrowBarbs(zTip, zAxis, xAxis, yAxis, 0.028f, ar, ag, ab, 0.96f, 2.2f);

            // Forward (+X) azimuth 0° reference tick
            var xTip = eyeMj + xAxis * 0.28f;
            AddSegmentGltf(eyeG, ToGltf(xTip), tr, tg, tb, 0.92f, 2.2f, StyleSolid);
            AddArrowBarbs(xTip, xAxis, zAxis, yAxis, 0.024f, tr, tg, tb, 0.92f, 1.9f);

            const float radius = 0.24f;
            AddRing(eyeMj, xAxis, yAxis, zAxis, radius, 0f, 36, tr, tg, tb, 0.92f, 2.2f, StyleSolid);

            float minRad = minElevDeg * (MathF.PI / 180f);
            float maxRad = maxElevDeg * (MathF.PI / 180f);
            AddRing(eyeMj, xAxis, yAxis, zAxis, radius * MathF.Cos(maxRad), radius * MathF.Sin(maxRad), 28, ar, ag, ab, 0.74f, 1.5f, StyleDashed);
            AddRing(eyeMj, xAxis, yAxis, zAxis, radius * MathF.Cos(minRad), radius * MathF.Sin(minRad), 28, tr, tg, tb, 0.56f, 1.3f, StyleDashed);

            // 8 elevation fan ribs (-7° and +52° boundaries)
            for (int i = 0; i < 8; i++)
            {
                float az = i * (MathF.PI * 2f / 8f);
                var radial = xAxis * MathF.Cos(az) + yAxis * MathF.Sin(az);
                var hi = eyeMj + radial * (radius * MathF.Cos(maxRad)) + zAxis * (radius * MathF.Sin(maxRad));
                var lo = eyeMj + radial * (radius * MathF.Cos(minRad)) + zAxis * (radius * MathF.Sin(minRad));
                AddSegmentGltf(eyeG, ToGltf(hi), ar, ag, ab, 0.55f, 1.3f, StyleDashed);
                AddSegmentGltf(eyeG, ToGltf(lo), tr, tg, tb, 0.45f, 1.2f, StyleDashed);
            }

            labels.Add(new DebugIndicatorLabel(ToGltf(eyeMj + zAxis * 0.19f), label, 0xFFFFBE4Fu, true, "lidar"));
        }

        public void AddMotor(MotorMountPose motor, bool focused, bool anyFocused, string label)
        {
            var (r, g, b, argb) = focused
                ? (1.00f, 0.88f, 0.35f, 0xFFFFE059u)
                : motor.PowerPort.ToLowerInvariant() switch
                {
                    "chassis" => (0.29f, 0.87f, 0.50f, 0xFF4ADE80u),
                    "gimbal" => (0.22f, 0.74f, 0.97f, 0xFF38BDF8u),
                    "shooter" => (0.98f, 0.57f, 0.24f, 0xFFFB923Cu),
                    _ => (0.75f, 0.52f, 0.99f, 0xFFC084FCu)
                };

            float alphaScale = anyFocused && !focused ? 0.25f : 1.0f;
            float widthScale = focused ? 1.45f : 1.0f;
            var axis = motor.AxisMj.LengthSquared() > 1e-6f ? Vector3.Normalize(motor.AxisMj) : Vector3.UnitZ;
            if (motor.InvertDir) axis = -axis;
            var (u, v) = OrthonormalBasis(axis);

            var anchorG = ToGltf(motor.AnchorMj);
            AddNodeGltf(anchorG, r, g, b, 0.96f * alphaScale, focused ? 8.2f : 5.4f);

            // Joint axis shaft & positive direction arrow
            var negEnd = motor.AnchorMj - axis * 0.055f;
            var posEnd = motor.AnchorMj + axis * 0.095f;
            AddSegmentGltf(ToGltf(negEnd), ToGltf(posEnd), r, g, b, 0.94f * alphaScale, 2.2f * widthScale, StyleSolid);
            AddArrowBarbs(posEnd, axis, u, v, 0.022f, r, g, b, 0.94f * alphaScale, 1.9f * widthScale);

            // 270° rotation direction arc around axis
            const int arcSegs = 14;
            const float arcR = 0.042f;
            const float arcSpan = MathF.PI * 1.5f;
            Vector3 prev = motor.AnchorMj + u * arcR;
            for (int i = 1; i <= arcSegs; i++)
            {
                float a = arcSpan * i / arcSegs;
                var cur = motor.AnchorMj + (u * MathF.Cos(a) + v * MathF.Sin(a)) * arcR;
                AddSegmentGltf(ToGltf(prev), ToGltf(cur), r, g, b, 0.76f * alphaScale, 1.5f * widthScale, StyleSolid);
                if (i == arcSegs)
                {
                    var tangent = Vector3.Normalize(-u * MathF.Sin(a) + v * MathF.Cos(a));
                    var inward = Vector3.Normalize(-(u * MathF.Cos(a) + v * MathF.Sin(a)));
                    AddArrowBarbs(cur, tangent, axis, inward, 0.014f, r, g, b, 0.82f * alphaScale, 1.5f * widthScale);
                }
                prev = cur;
            }

            // Dashed guide line from joint anchor to driven link center
            if (Vector3.Distance(motor.AnchorMj, motor.LinkPosMj) > 0.015f)
            {
                var linkG = ToGltf(motor.LinkPosMj);
                AddSegmentGltf(anchorG, linkG, r, g, b, 0.78f * alphaScale, 1.6f * widthScale, StyleDashed);
                AddNodeGltf(linkG, r, g, b, 0.85f * alphaScale, focused ? 5.6f : 3.6f);
            }

            if (!anyFocused || focused)
                labels.Add(new DebugIndicatorLabel(ToGltf(motor.AnchorMj + axis * 0.035f + Vector3.UnitZ * 0.025f), label, argb, focused, "motor"));
        }

        private void AddRing(Vector3 center, Vector3 xAxis, Vector3 yAxis, Vector3 zAxis, float radius, float zOffset,
            int steps, float r, float g, float b, float alpha, float widthPx, float style)
        {
            Vector3 prev = center + xAxis * radius + zAxis * zOffset;
            for (int i = 1; i <= steps; i++)
            {
                float a = i * (MathF.PI * 2f / steps);
                var cur = center + (xAxis * MathF.Cos(a) + yAxis * MathF.Sin(a)) * radius + zAxis * zOffset;
                AddSegmentGltf(ToGltf(prev), ToGltf(cur), r, g, b, alpha, widthPx, style);
                prev = cur;
            }
        }

        private void AddArrowBarbs(Vector3 tip, Vector3 dir, Vector3 orthoA, Vector3 orthoB, float size,
            float r, float g, float b, float alpha, float widthPx)
        {
            var tipG = ToGltf(tip);
            var back = tip - dir * size;
            AddSegmentGltf(tipG, ToGltf(back + orthoA * (size * 0.45f)), r, g, b, alpha, widthPx, StyleSolid);
            AddSegmentGltf(tipG, ToGltf(back - orthoA * (size * 0.45f)), r, g, b, alpha, widthPx, StyleSolid);
            AddSegmentGltf(tipG, ToGltf(back + orthoB * (size * 0.45f)), r, g, b, alpha, widthPx, StyleSolid);
            AddSegmentGltf(tipG, ToGltf(back - orthoB * (size * 0.45f)), r, g, b, alpha, widthPx, StyleSolid);
        }

        private static (Vector3 U, Vector3 V) OrthonormalBasis(Vector3 axis)
        {
            var refVec = MathF.Abs(Vector3.Dot(axis, Vector3.UnitZ)) < 0.9f ? Vector3.UnitZ : Vector3.UnitX;
            var u = Vector3.Normalize(Vector3.Cross(axis, refVec));
            var v = Vector3.Normalize(Vector3.Cross(axis, u));
            return (u, v);
        }

        public DebugIndicatorFrame Build() => new(segments.ToArray(), labels.ToArray());
    }
}
