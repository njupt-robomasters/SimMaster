using System.Runtime.InteropServices;
using System.Text.Json;
using SimMaster.Core;
using SimMaster.Engine.Protocol;

namespace SimMaster.Engine.Services;

/// <summary>
/// A single frame pump owns this state. Compare normalized values and encode
/// only changed RPCs. Commit after the asynchronous write succeeds, so a dropped
/// final frame (stop, empty roster, projectile reset) is always retried.
/// </summary>
internal sealed class RenderFrameWriter(AssetSlotPaths assets)
{
    private readonly record struct Vector(double X, double Y, double Z)
    {
        public void Write(Utf8JsonWriter w)
        {
            w.WriteNumberValue(X);
            w.WriteNumberValue(Y);
            w.WriteNumberValue(Z);
        }
    }

    private readonly record struct Camera(Vector Eye, double Yaw, double Pitch, double Fov);
    private readonly record struct Robot(int Number, string Id, string Profile, int Team, bool LightsOn, bool HidePitch,
        bool ShowHealthBar, int Unit, double Hp, double MaxHp, double Ratio, double Respawn, int Led,
        Vector Position, double Yaw, double Pitch, double Roll, int JointCount);
    private readonly record struct Shot(Vector Position, Vector Velocity);

    private sealed class Robots
    {
        public readonly List<Robot> Items = [];
        public readonly List<double> Joints = [];
    }

    private sealed class Projectiles
    {
        public readonly List<Shot> Active = [];
        public readonly List<Vector> Resting = [];
    }

    private readonly Dictionary<string, IReadOnlyList<string>> _joints = new(StringComparer.OrdinalIgnoreCase);
    private Camera? _camera, _nextCamera;
    private RenderPropProtocol.State? _props, _nextProps;
    private Robots _robots = new(), _nextRobots = new();
    private Projectiles _shots = new(), _nextShots = new();
    private bool _robotsSent, _shotsSent, _robotsChanged, _shotsChanged;

    public string? LocalRobotOwnerId { get; private set; }

    public void Prepare(JsonElement frame, JsonPacket packet)
    {
        _nextCamera = null;
        _nextProps = null;
        LocalRobotOwnerId = null;
        _robotsChanged = _shotsChanged = false;

        bool quality = frame.TryGetProperty("quality"u8, out var q) && q.ValueKind == JsonValueKind.Object;
        bool preview = quality && Flag(q, "previewAimbotCamera"u8);
        bool showHealth = !quality || Flag(q, "showOverheadHealthBars"u8, true);
        if ((preview && frame.TryGetProperty("industrialCamera"u8, out var camera) && camera.ValueKind == JsonValueKind.Object)
            || (frame.TryGetProperty("mainCamera"u8, out camera) && camera.ValueKind == JsonValueKind.Object))
        {
            WriteCamera(packet, camera);
        }

        if (frame.TryGetProperty("robots"u8, out var robots) && robots.ValueKind == JsonValueKind.Array)
            WriteRobots(packet, robots, Integer(frame, "cameraMode"u8, 3) == 1, showHealth);

        if (frame.TryGetProperty("projectiles"u8, out var shots) && shots.ValueKind == JsonValueKind.Array)
            WriteProjectiles(packet, shots);

        if (frame.TryGetProperty("props"u8, out var props) && props.ValueKind == JsonValueKind.Object)
        {
            var state = RenderPropProtocol.Read(props);
            if (state != _props)
            {
                RenderPropProtocol.Write(packet.BeginNotification("props.setState"), state);
                packet.EndNotification();
                _nextProps = state;
            }
        }
    }

    public void Commit()
    {
        if (_nextCamera.HasValue) _camera = _nextCamera;
        if (_nextProps.HasValue) _props = _nextProps;
        if (_robotsChanged)
        {
            (_robots, _nextRobots) = (_nextRobots, _robots);
            _robotsSent = true;
        }
        if (_shotsChanged)
        {
            (_shots, _nextShots) = (_nextShots, _shots);
            _shotsSent = true;
        }
    }

    private void WriteCamera(JsonPacket packet, JsonElement camera)
    {
        if (!TryVector(camera, "position"u8, out var eye) || !TryVector(camera, "target"u8, out var target)) return;
        double dx = target.X - eye.X, dy = target.Y - eye.Y, dz = target.Z - eye.Z;
        double horiz = Math.Sqrt(dx * dx + dz * dz);
        var current = new Camera(eye, horiz > 1e-7 ? Math.Atan2(dx, dz) : 0.0,
            horiz > 1e-7 || Math.Abs(dy) > 1e-7 ? Math.Clamp(Math.Atan2(dy, horiz), -1.56, 1.56) : 0.0,
            Math.Clamp(Number(camera, "fovDeg"u8, 68), 45.0, 105.0));
        if (current == _camera) return;

        var w = packet.BeginNotification("camera.set");
        w.WriteStartObject();
        w.WriteStartArray("eye"u8);
        current.Eye.Write(w);
        w.WriteEndArray();
        w.WriteNumber("yaw"u8, current.Yaw);
        w.WriteNumber("pitch"u8, current.Pitch);
        w.WriteNumber("fovDeg"u8, current.Fov);
        w.WriteEndObject();
        packet.EndNotification();
        _nextCamera = current;
    }

    private void WriteRobots(JsonPacket packet, JsonElement robots, bool fpv, bool showHealth)
    {
        var items = _nextRobots.Items;
        var joints = _nextRobots.Joints;
        items.Clear();
        joints.Clear();
        foreach (var r in robots.EnumerateArray())
        {
            if (r.ValueKind != JsonValueKind.Object) continue;
            var previous = items.Count < _robots.Items.Count ? _robots.Items[items.Count] : default;
            int number = Integer(r, "robotId"u8, 3);
            bool hasTeam = r.TryGetProperty("team"u8, out var t) && t.ValueKind == JsonValueKind.String;
            int team = hasTeam && (t.ValueEquals("blue"u8) || (!t.ValueEquals("red"u8) &&
                    string.Equals(t.GetString(), "blue", StringComparison.OrdinalIgnoreCase))) ? 1 : 0;
            var id = previous.Id is not null && previous.Number == number && previous.Team == team
                ? previous.Id : $"{(team == 0 ? "r" : "b")}{number}";
            var profile = RobotVehicleCatalog.DefaultPackageId;
            if (r.TryGetProperty("profileId"u8, out var p) && p.ValueKind == JsonValueKind.String)
                profile = previous.Profile is not null && p.ValueEquals(previous.Profile) ? previous.Profile : p.GetString()!;
            int unit = r.TryGetProperty("stickerNumber"u8, out var sticker) && sticker.ValueKind == JsonValueKind.Number
                && sticker.TryGetInt32(out var n)
                ? Math.Clamp(n, 0, 9) : number % 100;
            double hp = Math.Max(0.0, Number(r, "hp"u8, 200));
            double maxHp = Math.Max(1.0, Number(r, "maxHp"u8, 200));
            double ratio = Math.Clamp(Number(r, "hpRatio"u8, hp / maxHp), 0, 1);
            double respawn = Math.Clamp(Number(r, "respawnProgress"u8), 0, 1);
            bool local = Flag(r, "isLocalPlayer"u8);
            if (local && LocalRobotOwnerId is null)
                LocalRobotOwnerId = !hasTeam && number >= 100 ? $"b{number}" : id;
            bool hidePitch = fpv && local;
            bool lightsOn = Flag(r, "isAlive"u8, true) && hp > 0;

            TryVector(r, "position"u8, out var position);
            var (yaw, pitch, roll) = Rotation(r);
            int first = joints.Count;
            AppendJoints(joints, profile, r);
            items.Add(new(number, id, profile, team, lightsOn, hidePitch, showHealth && !hidePitch, unit,
                hp, maxHp, ratio, respawn, Integer(r, "ledState"u8), position, yaw, pitch, roll, joints.Count - first));
        }
        if (_robotsSent && Same(items, _robots.Items) && Same(joints, _robots.Joints)) return;

        var w = packet.BeginNotification("robots.setStates");
        w.WriteStartObject();
        w.WriteStartArray("robots"u8);
        int offset = 0;
        foreach (var item in items)
        {
            w.WriteStartObject();
            w.WriteString("id"u8, item.Id);
            w.WriteString("profileId"u8, item.Profile);
            w.WriteNumber("team"u8, item.Team);
            w.WriteBoolean("visible"u8, true);
            w.WriteBoolean("lightsOn"u8, item.LightsOn);
            w.WriteBoolean("hidePitchInFpv"u8, item.HidePitch);
            w.WriteBoolean("showHealthBar"u8, item.ShowHealthBar);
            w.WriteNumber("unitNumber"u8, item.Unit);
            w.WriteNumber("hp"u8, item.Hp);
            w.WriteNumber("maxHp"u8, item.MaxHp);
            w.WriteNumber("hpRatio"u8, item.Ratio);
            w.WriteNumber("respawnProgress"u8, item.Respawn);
            w.WriteNumber("ledState"u8, item.Led);
            w.WriteStartArray("chassisPos"u8);
            item.Position.Write(w);
            w.WriteEndArray();
            w.WriteNumber("chassisYaw"u8, item.Yaw);
            w.WriteNumber("chassisPitch"u8, item.Pitch);
            w.WriteNumber("chassisRoll"u8, item.Roll);
            w.WriteStartArray("jointPositions"u8);
            for (int i = 0; i < item.JointCount; i++) w.WriteNumberValue(joints[offset++]);
            w.WriteEndArray();
            w.WriteEndObject();
        }
        w.WriteEndArray();
        w.WriteEndObject();
        packet.EndNotification();
        _robotsChanged = true;
    }

    private void AppendJoints(List<double> values, string profile, JsonElement robot)
    {
        if (!_joints.TryGetValue(profile, out var names))
        {
            try { names = EngineAssetLocator.ResolveRobotDescriptor(assets, profile).SyncJoints; }
            catch (FileNotFoundException) { names = []; }
            _joints.Add(profile, names);
        }

        bool supplied = robot.TryGetProperty("joints"u8, out var joints) && joints.ValueKind == JsonValueKind.Object;
        if (names.Count == 0)
        {
            if (supplied)
                foreach (var joint in joints.EnumerateObject())
                    if (joint.Value.ValueKind == JsonValueKind.Number && joint.Value.TryGetDouble(out var v) && double.IsFinite(v))
                        values.Add(v);
            return;
        }

        for (int i = 0; i < names.Count; i++)
        {
            var name = names[i];
            if (supplied && joints.TryGetProperty(name, out var joint) && joint.ValueKind == JsonValueKind.Number
                && joint.TryGetDouble(out var v) && double.IsFinite(v))
                values.Add(v);
            else if (name.Contains("yaw", StringComparison.OrdinalIgnoreCase))
                values.Add(Number(robot, "gimbalYawRad"u8));
            else if (name.Contains("pitch", StringComparison.OrdinalIgnoreCase))
                values.Add(Number(robot, "gimbalPitchRad"u8));
            else
                values.Add(0);
        }
    }

    private void WriteProjectiles(JsonPacket packet, JsonElement shots)
    {
        var active = _nextShots.Active;
        var resting = _nextShots.Resting;
        active.Clear();
        resting.Clear();
        foreach (var shot in shots.EnumerateArray())
        {
            if (shot.ValueKind != JsonValueKind.Object || !TryVector(shot, "position"u8, out var position)) continue;
            if (Flag(shot, "isResting"u8)) resting.Add(position);
            else
            {
                TryVector(shot, "velocity"u8, out var velocity);
                active.Add(new(position, velocity));
            }
        }

        var previous = _shots.Resting;
        bool sameResting = Same(resting, previous);
        if (_shotsSent && sameResting && Same(active, _shots.Active)) return;

        var w = packet.BeginNotification("projectiles.setStates");
        w.WriteStartObject();
        w.WriteStartArray("active"u8);
        foreach (var shot in active)
        {
            shot.Position.Write(w);
            shot.Velocity.Write(w);
            w.WriteNumberValue(0.05);
            w.WriteNumberValue(-1.0);
        }
        w.WriteEndArray();

        if (!sameResting)
        {
            // The native renderer supports indexed writes. Only truncation
            // needs to clear old slots; a flying shot never resets resting age.
            bool reset = previous.Count == 0 || resting.Count < previous.Count;
            if (reset) w.WriteBoolean("reset"u8, true);
            w.WriteStartArray(reset ? "resting"u8 : "restingAdded"u8);
            for (int i = 0; i < resting.Count; i++)
            {
                if (!reset && i < previous.Count && resting[i] == previous[i]) continue;
                w.WriteNumberValue(i);
                resting[i].Write(w);
                w.WriteNumberValue(0.5);
            }
            w.WriteEndArray();
        }
        w.WriteEndObject();
        packet.EndNotification();
        _shotsChanged = true;
    }

    private static bool Same<T>(List<T> a, List<T> b) where T : struct, IEquatable<T> =>
        CollectionsMarshal.AsSpan(a).SequenceEqual(CollectionsMarshal.AsSpan(b));

    private static bool Flag(JsonElement parent, ReadOnlySpan<byte> name, bool fallback = false) =>
        parent.TryGetProperty(name, out var v) && v.ValueKind is JsonValueKind.True or JsonValueKind.False
            ? v.GetBoolean() : fallback;

    private static double Number(JsonElement parent, ReadOnlySpan<byte> name, double fallback = 0) =>
        parent.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number
            && v.TryGetDouble(out var d) && double.IsFinite(d) ? d : fallback;

    private static int Integer(JsonElement parent, ReadOnlySpan<byte> name, int fallback = 0) =>
        parent.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number
            && v.TryGetInt32(out var i) ? i : fallback;

    // MuJoCo Z-up coordinates -> glTF Y-up.
    private static bool TryVector(JsonElement parent, ReadOnlySpan<byte> name, out Vector result)
    {
        result = default;
        if (!parent.TryGetProperty(name, out var v) || v.ValueKind != JsonValueKind.Object) return false;
        result = new(Number(v, "x"u8), Number(v, "z"u8), -Number(v, "y"u8));
        return true;
    }

    private static (double Yaw, double Pitch, double Roll) Rotation(JsonElement robot)
    {
        if (!robot.TryGetProperty("orientation"u8, out var q) || q.ValueKind != JsonValueKind.Object) return default;
        double x = Number(q, "x"u8), y = Number(q, "z"u8), z = -Number(q, "y"u8), w = Number(q, "w"u8, 1);
        double len = Math.Sqrt(x * x + y * y + z * z + w * w);
        if (len < 1e-12) return default;
        x /= len;
        y /= len;
        z /= len;
        w /= len;

        // Rotation matrix R = Ry(yaw) * Rz(pitch) * Rx(roll).
        double r00 = 1.0 - 2.0 * (y * y + z * z);
        double r10 = 2.0 * (x * y + z * w);
        double r11 = 1.0 - 2.0 * (x * x + z * z);
        double r12 = 2.0 * (y * z - x * w);
        double r20 = 2.0 * (x * z - y * w);
        return (Math.Atan2(-r20, r00), Math.Asin(Math.Clamp(r10, -1.0, 1.0)), Math.Atan2(-r12, r11));
    }
}
