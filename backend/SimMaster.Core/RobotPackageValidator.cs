using System.Numerics;
using System.Text.Json;
using System.Xml;
using System.Xml.Linq;

namespace SimMaster.Core;

/// <summary>Validates a complete package before exposing it to the room or native loaders.</summary>
public static class RobotPackageValidator
{
    private static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    public static bool IsIdentifier(string? id) => id is { Length: > 0 and <= 64 }
        && id.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-');

    public static RobotPackageDescriptor Load(string manifest)
    {
        var file = Path.GetFullPath(manifest);
        var directory = Path.GetDirectoryName(file)!;
        var stage = "robot.json";
        try
        {
            Require(new DirectoryInfo(directory).LinkTarget is null, "package directory must not be a link");
            using var doc = ReadJson(ResolveFile(directory, Path.GetFileName(file)));
            var root = doc.RootElement;
            var package = ReadManifest(root) with { DirectoryPath = directory };
            Require(Path.GetFileName(directory) == package.ProfileId, "profileId must equal the directory name");
            stage = "visualPath";
            var visual = ResolveFile(directory, package.VisualPath);
            stage = "materialsPath";
            var materials = ResolveFile(directory, package.MaterialsPath);
            stage = "physicsPath";
            var physics = ResolveFile(directory, package.PhysicsPath);
            var bodies = CheckPhysics(package, root, physics);
            stage = "materialsPath / visualPath";
            CheckVisual(package, bodies, visual, materials);
            stage = "ecu.json";
            var boards = File.Exists(Path.Combine(directory, stage)) ? ReadBoards(ResolveFile(directory, stage), bodies) : [];
            return package with { Boards = boards };
        }
        catch (Exception error) when (error is InvalidDataException or JsonException or XmlException or IOException
            or UnauthorizedAccessException or KeyNotFoundException or InvalidOperationException or ArgumentException
            or FormatException or OverflowException or NotSupportedException)
        {
            throw new InvalidDataException($"{file} [{stage}] {error.Message}", error);
        }
    }

    public static string ResolveFile(string directory, string relative)
    {
        Require(!string.IsNullOrWhiteSpace(relative) && !relative.Contains(':') && !relative.Contains('\\')
            && !Path.IsPathRooted(relative), $"expected a relative file path, got '{relative}'");
        var path = Path.GetFullPath(directory);
        foreach (var part in relative.Split('/'))
        {
            Require(part is not ("." or ".." or "") && part == part.TrimEnd(' ', '.'), $"invalid path '{relative}'");
            path = Path.Combine(path, part);
            Require((File.GetAttributes(path) & FileAttributes.ReparsePoint) == 0, $"links are forbidden in '{relative}'");
        }
        Require(File.Exists(path), $"missing file '{relative}'");
        return path;
    }

    private static void Require(bool condition, string message)
    {
        if (!condition) throw new InvalidDataException(message);
    }

    private static JsonDocument ReadJson(string path) => JsonDocument.Parse(File.ReadAllBytes(path));

    private static JsonElement Field(JsonElement obj, string key)
    {
        if (obj.ValueKind != JsonValueKind.Object || !obj.TryGetProperty(key, out var field))
            throw new InvalidDataException($"missing field '{key}'");
        return field;
    }

    private static string Text(JsonElement obj, string key)
    {
        var value = Field(obj, key);
        if (value.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(value.GetString()))
            throw new InvalidDataException($"'{key}' must be a non-empty string");
        return value.GetString()!;
    }

    private static float Number(JsonElement obj, string key, float min = float.MinValue, float max = float.MaxValue)
    {
        var field = Field(obj, key);
        if (field.ValueKind != JsonValueKind.Number || !field.TryGetSingle(out var value) || !(value >= min && value <= max))
            throw new InvalidDataException($"invalid number for '{key}'");
        return value;
    }

    private static string[] Names(JsonElement root, string key)
    {
        var names = Field(root, key).EnumerateArray().Select(name => name.GetString() ?? "").ToArray();
        Require(names.Length > 0 && names.All(name => !string.IsNullOrWhiteSpace(name)) && names.Distinct().Count() == names.Length,
            $"'{key}' requires unique, non-empty names");
        return names;
    }

    private static Vector3 Vector(JsonElement parent, string key)
    {
        var a = Field(parent, key);
        Require(a.ValueKind == JsonValueKind.Array && a.GetArrayLength() == 3, $"'{key}' requires three coordinates");
        var value = new Vector3(a[0].GetSingle(), a[1].GetSingle(), a[2].GetSingle());
        Require(float.IsFinite(value.LengthSquared()), $"invalid vector '{key}'");
        return value;
    }

    private static RobotMount Mount(JsonElement obj, string id)
    {
        var pose = Field(obj, "localPose");
        return new(id, Text(obj, "mountLink"), Vector(pose, "xyz"),
            pose.TryGetProperty("rpyDeg", out _) ? Vector(pose, "rpyDeg") : default);
    }

    internal static RobotPackageDescriptor ReadManifest(JsonElement root)
    {
        Require(Field(root, "schemaVersion").ValueKind == JsonValueKind.Number &&
            Field(root, "schemaVersion").TryGetInt32(out int version) && version == 4, "expected schemaVersion 4");
        Require(Text(root, "coordinateConvention") == "mujoco_z_up", "expected coordinateConvention mujoco_z_up");
        var id = Text(root, "profileId");
        Require(IsIdentifier(id), $"invalid profileId '{id}'");
        var standing = Field(root, "standingPose");
        Number(standing, "bodyHeightM", float.Epsilon);
        var joints = Field(root, "joints");
        var yaw = Field(joints, "gimbalYaw");
        var pitch = Field(joints, "gimbalPitch");
        var min = Number(pitch, "minDeg", -180, 180);
        var max = Number(pitch, "maxDeg", min, 180);
        var slots = Field(root, "mounts");
        var camera = Field(slots, "fpv");
        var fpv = Mount(camera, "fpv");
        var tpv = Field(slots, "tpv");
        var armor = Field(slots, "armor").EnumerateArray().Select((link, index) =>
        {
            Require(Field(link, "id").GetInt32() == index && Text(link, "parentLink") == "base_link",
                "mounts.armor requires consecutive IDs on base_link");
            var normal = Vector(link, "outwardNormalMj");
            Require(normal.LengthSquared() > 1e-8f, "mounts.armor has zero normal");
            return new ArmorMount(Vector(link, "localPosMj"), Vector3.Normalize(normal));
        }).ToArray();
        Require(armor.Length > 0, "missing mounts.armor");
        RobotMount[] Sensors(string key) => slots.TryGetProperty(key, out var list)
            ? list.EnumerateArray().Select(item => Mount(item, Text(item, "id"))).ToArray() : [];
        static Vector3 ToGltf(Vector3 value) => new(value.X, value.Z, -value.Y);
        var sightRotation = Quaternion.CreateFromAxisAngle(Vector3.UnitZ, -fpv.LocalRpyDeg.Z * (MathF.PI / 180f));
        var drive = Field(root, "directDrive").Deserialize<DirectDriveTuning>(Json)
            ?? throw new InvalidDataException("missing directDrive");
        Require(drive.MaxSpeedMps > 0 && drive.AccelMps2 > 0 && drive.SpinTopAccelRadS2 > 0
            && drive.StopDecelMps2 > 0 && drive.JumpVelocityMps >= 0
            && drive.EffectivePowerLimit.MaxPowerW > 0, "invalid directDrive limits");
        var sync = Names(root, "syncJoints");
        Require(sync.Length <= 64, "syncJoints exceeds the 64-channel limit");
        var profile = new RobotPackageDescriptor(id, Text(root, "displayNameKey"), Names(root, "roles"), Names(root, "capabilitySlots"),
            Text(root, "visualPath"), Text(root, "materialsPath"), Text(root, "physicsPath"),
            Number(standing, "baseHeightM", 0), Number(standing, "wheelRadiusM", float.Epsilon),
            Number(standing, "collisionRadiusM", float.Epsilon), Number(standing, "collisionHeightM", float.Epsilon),
            min, max, ToGltf(Vector(yaw, "offsetMj")), ToGltf(Vector(pitch, "offsetMj")),
            ToGltf(Vector3.Transform(fpv.LocalPositionMj, sightRotation)), Number(camera, "fovDeg", 1, 179),
            Number(tpv, "distanceM", float.Epsilon), Number(tpv, "heightOffsetM"), Number(tpv, "lookAheadHeightM"),
            Number(tpv, "fovDeg", 1, 179), drive)
        {
            ChassisSummaryKey = root.TryGetProperty("chassisSummaryKey", out _) ? Text(root, "chassisSummaryKey") : id,
            SortOrder = root.TryGetProperty("sortOrder", out var order) ? order.GetInt32() : 100,
            YawJoint = Text(yaw, "joint"), PitchJoint = Text(pitch, "joint"), SyncJoints = sync,
            Kinematics = ReadKinematics(root), ArmorMounts = armor, Muzzle = Mount(Field(slots, "muzzle"), "muzzle"),
            FpvMount = fpv, TpvMount = new("tpv", Text(tpv, "mountLink"), default, default),
            IndustrialCameras = Sensors("industrialCameras"), Lidars = Sensors("lidars")
        };
        Require(profile.Muzzle.LocalPositionMj.LengthSquared() > 1e-8f, "mounts.muzzle requires a non-zero barrel offset");
        Require(profile.Muzzle.Link == Text(pitch, "link") && fpv.Link == profile.Muzzle.Link, "muzzle and fpv must mount to the pitch link");
        return profile;
    }

    private static DirectKinematics ReadKinematics(JsonElement root)
    {
        var k = Field(root, "kinematics");
        var wheels = Names(k, "wheelJoints");
        Require(wheels.Length >= 2, "kinematics.wheelJoints requires at least two wheels");
        foreach (var key in new[] { "canStrafe", "canJump" })
            Require(Field(k, key).ValueKind is JsonValueKind.True or JsonValueKind.False, $"kinematics.{key} must be boolean");
        var motion = k.Deserialize<DirectKinematics>(Json)!;
        if (motion.Fold is { } fold)
        {
            Require(fold.PitchRateRadS > 0 && fold.YawRateRadS > 0 && fold.FoldedHeightM > 0
                && fold.StandingHeightM > fold.FoldedHeightM, "invalid kinematics.fold");
        }
        var legs = new List<LegTransmission>();
        if (root.TryGetProperty("transmissions", out var transmissions))
        {
            foreach (var entry in transmissions.EnumerateObject())
            {
                var item = entry.Value;
                if (Text(item, "type") != "symmetric_five_bar") continue;
                var pair = Names(item, "joints");
                Require(pair.Length == 2, $"transmissions.{entry.Name} requires hip and knee joints");
                legs.Add(new(Text(item, "wheelJoint"), pair, item.TryGetProperty("tendon", out _) ? Text(item, "tendon") : null));
            }
        }
        if (legs.Count > 0)
        {
            Require(wheels.Length == 2 && legs.Count == 2 && wheels.All(wheel => legs.Count(leg => leg.WheelJoint == wheel) == 1),
                "each driven wheel needs one five-bar transmission");
            Require(motion.LowLengthM > Math.Abs(motion.ThighLengthM - motion.CalfLengthM)
                && motion.LowLengthM < motion.MiddleLengthM && motion.MiddleLengthM < motion.HighLengthM
                && motion.HighLengthM < motion.ThighLengthM + motion.CalfLengthM, "invalid kinematics leg lengths");
        }
        return motion with { Legs = legs.OrderBy(leg => Array.IndexOf(wheels, leg.WheelJoint)).ToArray() };
    }

    private static HashSet<string> CheckPhysics(RobotPackageDescriptor profile, JsonElement root, string physics)
    {
        var model = XElement.Load(physics);
        Require(model.Name == "mujoco" && !model.Descendants("include").Any(), "expected a self-contained MJCF");
        foreach (var mesh in model.Elements("asset").Elements("mesh"))
            ResolveFile(Path.GetDirectoryName(physics)!, (string?)mesh.Attribute("file") ?? "");
        var body = model.Element("worldbody")?.Elements("body").SingleOrDefault();
        if ((string?)body?.Attribute("name") != "base_link" || (string?)body.Element("freejoint")?.Attribute("name") != "root_free")
            throw new InvalidDataException("expected a single base_link body with root_free freejoint");
        Require(body.Descendants("freejoint").Count() == 1 && body.Descendants("joint").All(j =>
            (string?)j.Attribute("type") is null or "hinge" or "slide"), "only hinge and slide joints are supported below base_link");
        var bodies = body.DescendantsAndSelf("body").Attributes("name").Select(x => x.Value).ToHashSet();
        var joints = body.Descendants("joint").Where(j => j.Attribute("name") != null)
            .ToDictionary(j => j.Attribute("name")!.Value);
        var actuators = model.Elements("actuator").Elements().Attributes("joint").Select(x => x.Value).ToHashSet();
        foreach (var name in profile.SyncJoints) Require(joints.ContainsKey(name), $"syncJoints references missing joint '{name}'");
        foreach (var joint in Field(root, "joints").EnumerateObject())
        {
            var name = Text(joint.Value, "joint");
            Require(joints.TryGetValue(name, out var node) && (string?)node.Parent?.Attribute("name") == Text(joint.Value, "link"),
                $"joints.{joint.Name} has inconsistent joint/link '{name}'");
        }
        void Motor(string name)
        {
            Require(!string.IsNullOrWhiteSpace(name) && profile.SyncJoints.Contains(name) && actuators.Contains(name),
                $"missing synchronized actuator for '{name}'");
        }
        Motor(profile.YawJoint);
        Motor(profile.PitchJoint);
        foreach (var name in profile.Kinematics.WheelJoints) Motor(name);
        foreach (var leg in profile.Kinematics.Legs)
        {
            foreach (var name in leg.Joints) Motor(name);
            if (leg.Tendon != null) Require(model.Elements("tendon").Elements("spatial").Any(x => (string?)x.Attribute("name") == leg.Tendon),
                $"missing tendon '{leg.Tendon}'");
        }
        if (profile.Kinematics.Fold is { } fold)
        {
            Motor(fold.SmallYawJoint);
            Motor(fold.PitchJoint);
            Require(!string.IsNullOrWhiteSpace(fold.FollowerJoint) && joints.ContainsKey(fold.FollowerJoint),
                $"missing fold follower '{fold.FollowerJoint}'");
        }
        void Link(string name) => Require(bodies.Contains(name), $"missing mountLink '{name}'");
        Link(profile.Muzzle.Link);
        Link(profile.FpvMount.Link);
        Link(profile.TpvMount.Link);
        foreach (var sensor in profile.Lidars.Concat(profile.IndustrialCameras)) Link(sensor.Link);
        if (Field(root, "mounts").TryGetProperty("rearLed", out var rear)) Link(Text(rear, "mountLink"));
        return bodies;
    }

    private static void CheckVisual(RobotPackageDescriptor profile, HashSet<string> bodies, string file, string materials)
    {
        using var slots = ReadJson(materials);
        Require(Field(slots.RootElement, "schemaVersion").GetInt32() == 2, "expected materials schemaVersion 2");
        var bindings = Field(slots.RootElement, "links");
        var mapped = new HashSet<string>();
        foreach (var link in bindings.EnumerateObject())
        {
            var name = Text(link.Value, "joint");
            Require(bodies.Contains(link.Name) && profile.SyncJoints.Contains(name) && Vector(link.Value, "axis").LengthSquared() > 0,
                $"invalid link '{link.Name}' or joint '{name}'");
            mapped.Add(name);
        }
        Require(mapped.SetEquals(profile.SyncJoints), "materials links must cover syncJoints");
        using var binary = new BinaryReader(File.OpenRead(file));
        Require(binary.ReadUInt32() == 0x46546C67 && binary.ReadUInt32() == 2 && binary.ReadUInt32() == binary.BaseStream.Length,
            "invalid GLB header or length");
        var size = binary.ReadInt32();
        Require(size > 0 && size <= binary.BaseStream.Length - 28 && binary.ReadUInt32() == 0x4E4F534A, "invalid GLB JSON chunk");
        using var gltf = JsonDocument.Parse(binary.ReadBytes(size));
        var doc = gltf.RootElement;
        var buffers = Field(doc, "buffers");
        Require(buffers.GetArrayLength() == 1 || IsEmbeddedMeshopt(doc, buffers), "invalid GLB buffers");
        var buffer = buffers[0];
        if (doc.TryGetProperty("images", out var images))
            foreach (var image in images.EnumerateArray())
                Require(!image.TryGetProperty("uri", out _), "GLB images must be embedded");
        Require(!buffer.TryGetProperty("uri", out _), "GLB buffers must be embedded");
        var length = binary.ReadUInt32();
        Require(binary.ReadUInt32() == 0x004E4942 && binary.BaseStream.Length - binary.BaseStream.Position == length &&
            length - Field(buffer, "byteLength").GetUInt32() <= 3, "invalid GLB binary chunk");
        var nodes = CheckLinks(Field(doc, "nodes"));
        foreach (var link in bindings.EnumerateObject()) Require(nodes.Contains(link.Name), $"missing GLB node '{link.Name}'");
        var names = Field(slots.RootElement, "materials");
        foreach (var material in Field(doc, "materials").EnumerateArray())
        {
            var name = Text(material, "name");
            Require(names.TryGetProperty(name, out _), $"missing material '{name}'");
        }
    }

    private static bool IsEmbeddedMeshopt(JsonElement doc, JsonElement buffers)
    {
        // The second virtual buffer describes decoded bytes. It has no external data source.
        const string ext = "EXT_meshopt_compression";
        if (buffers.GetArrayLength() != 2 ||
            !Field(doc, "extensionsRequired").EnumerateArray().Any(item => item.GetString() == ext)) return false;
        var fallback = buffers[1];
        if (fallback.TryGetProperty("uri", out _) || Field(fallback, "byteLength").GetInt32() is < 1 or > 128 * 1024 * 1024 ||
            !Field(Field(Field(fallback, "extensions"), ext), "fallback").GetBoolean()) return false;
        bool found = false;
        foreach (var view in Field(doc, "bufferViews").EnumerateArray())
        {
            var index = Field(view, "buffer").GetInt32();
            if (index == 0) continue;
            if (index != 1 || Field(Field(Field(view, "extensions"), ext), "buffer").GetInt32() != 0) return false;
            found = true;
        }
        return found;
    }

    private static HashSet<string> CheckLinks(JsonElement raw)
    {
        // Match render/assets/resident.cpp. A quantized mesh-only child is baked
        // into its parent, so it does not consume a separate transform slot.
        var children = new HashSet<int>();
        var names = new HashSet<string>(StringComparer.Ordinal);
        int count = raw.GetArrayLength();
        foreach (var node in raw.EnumerateArray())
            if (node.TryGetProperty("children", out var list))
                foreach (var child in list.EnumerateArray())
                {
                    var index = child.GetInt32();
                    Require(index >= 0 && index < count && children.Add(index), "invalid GLB child index");
                }
        int links = 0;
        for (var index = 0; index < count; ++index)
        {
            var node = raw[index];
            if (node.TryGetProperty("name", out var name) && name.GetString() is { Length: > 0 } value)
                names.Add(value);
            else if (children.Contains(index) && node.TryGetProperty("mesh", out _) &&
                     (!node.TryGetProperty("children", out var list) || list.GetArrayLength() == 0))
                continue;
            ++links;
        }
        Require(names.Contains("base_link") && links <= 28, "expected base_link and at most 28 GLB links");
        return names;
    }

    private static McuBoardSpec[] ReadBoards(string file, HashSet<string> bodies)
    {
        using var doc = ReadJson(file);
        Require(Field(doc.RootElement, "schemaVersion").GetInt32() == 2, "expected ECU schemaVersion 2");
        var ids = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var boards = Field(doc.RootElement, "boards");
        Require(boards.GetArrayLength() is > 0 and <= 32, "expected 1–32 ECU boards");
        return boards.EnumerateArray().Select(board =>
        {
            var id = Text(board, "boardId");
            var model = Text(board, "type");
            BoardProfile.Resolve(board.TryGetProperty("profile", out _) ? Text(board, "profile") : model);
            if (board.TryGetProperty("mips", out var mips))
                Require(mips.TryGetInt32(out var budget) && budget > 0, $"invalid mips for '{id}'");
            Require(IsIdentifier(id) && ids.Add(id), $"invalid or duplicate boardId '{id}'");
            Require(bodies.Contains(Text(board, "mountLink")), $"invalid board mountLink for '{id}'");
            ResolveFile(Path.GetDirectoryName(file)!, Text(board, "firmwarePath"));
            return new McuBoardSpec(id, board.TryGetProperty("displayNameKey", out _) ? Text(board, "displayNameKey") : id,
                board.TryGetProperty("boardModelKey", out _) ? Text(board, "boardModelKey") : model);
        }).ToArray();
    }
}
