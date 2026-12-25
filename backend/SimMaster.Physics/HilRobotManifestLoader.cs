using System.Numerics;
using System.Text.Json;
using SimMaster.Core;

namespace SimMaster.Physics;

/// <summary>
/// Headless physics/MCU manifest loader for shared assets/robots/&lt;profileId&gt;/robot.json + ecu.json.
/// Decouples native HIL physics from desktop GLB visual checks so Web Meshopt multi-buffer GLBs never block MCU HIL.
/// </summary>
public static class HilRobotManifestLoader
{
    private static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    public static RobotPackageDescriptor LoadFromAssets(AssetSlotPaths assets, string? profileId)
    {
        var id = string.IsNullOrWhiteSpace(profileId) ? RobotVehicleCatalog.DefaultPackageId : profileId.Trim();
        var roots = new List<string>();
        if (!string.IsNullOrWhiteSpace(assets.AssetsRootDir))
            roots.Add(Path.Combine(assets.AssetsRootDir, "robots"));
        roots.AddRange(assets.RobotRoots);

        foreach (var root in roots.Distinct(StringComparer.OrdinalIgnoreCase))
        {
            var candidate = Path.Combine(root, id, "robot.json");
            if (File.Exists(candidate))
                return Load(candidate);
        }

        throw new FileNotFoundException($"Robot manifest not found for profile '{id}'.");
    }

    public static RobotPackageDescriptor Load(string robotJsonPath)
    {
        var file = Path.GetFullPath(robotJsonPath);
        var directory = Path.GetDirectoryName(file)
            ?? throw new InvalidDataException($"Invalid robot.json path: '{robotJsonPath}'.");

        using var doc = JsonDocument.Parse(File.ReadAllBytes(file));
        var root = doc.RootElement;

        var id = Text(root, "profileId");
        var standing = Field(root, "standingPose");
        var joints = Field(root, "joints");
        var yaw = Field(joints, "gimbalYaw");
        var pitch = Field(joints, "gimbalPitch");
        var slots = Field(root, "mounts");
        var fpvObj = Field(slots, "fpv");
        var fpv = Mount(fpvObj, "fpv");
        var tpv = Field(slots, "tpv");

        var armor = Field(slots, "armor").EnumerateArray().Select(link =>
        {
            var normal = Vec(link, "outwardNormalMj");
            return new ArmorMount(Vec(link, "localPosMj"), normal.LengthSquared() > 1e-8f ? Vector3.Normalize(normal) : Vector3.UnitX);
        }).ToArray();

        RobotMount[] ReadMounts(string key) => slots.TryGetProperty(key, out var list)
            ? list.EnumerateArray().Select(item => Mount(item, Text(item, "id"))).ToArray()
            : [];

        static Vector3 ToGltf(Vector3 v) => new(v.X, v.Z, -v.Y);
        var sightRot = Quaternion.CreateFromAxisAngle(Vector3.UnitZ, -fpv.LocalRpyDeg.Z * (MathF.PI / 180f));
        var drive = Field(root, "directDrive").Deserialize<DirectDriveTuning>(Json) ?? new DirectDriveTuning();
        var sync = Names(root, "syncJoints");

        var kinEl = Field(root, "kinematics");
        var wheels = Names(kinEl, "wheelJoints");
        var motion = kinEl.Deserialize<DirectKinematics>(Json) ?? new DirectKinematics(wheels, CanStrafe: false, CanJump: false);
        var legs = new List<LegTransmission>();
        if (root.TryGetProperty("transmissions", out var transmissions))
        {
            foreach (var entry in transmissions.EnumerateObject())
            {
                var item = entry.Value;
                if (!string.Equals(Text(item, "type"), "symmetric_five_bar", StringComparison.Ordinal)) continue;
                var pair = Names(item, "joints");
                legs.Add(new(Text(item, "wheelJoint"), pair, item.TryGetProperty("tendon", out _) ? Text(item, "tendon") : null));
            }
        }
        motion = motion with { Legs = legs.OrderBy(leg => Array.IndexOf(wheels, leg.WheelJoint)).ToArray() };

        var boards = ReadBoardsIfPresent(Path.Combine(directory, "ecu.json"));

        return new RobotPackageDescriptor(
            ProfileId: id,
            DisplayNameKey: Text(root, "displayNameKey"),
            Roles: Names(root, "roles"),
            CapabilitySlots: Names(root, "capabilitySlots"),
            VisualPath: Text(root, "visualPath"),
            MaterialsPath: Text(root, "materialsPath"),
            PhysicsPath: Text(root, "physicsPath"),
            StandingBaseHeightM: Num(standing, "baseHeightM"),
            WheelRadiusM: Num(standing, "wheelRadiusM"),
            CollisionRadiusM: Num(standing, "collisionRadiusM"),
            CollisionHeightM: Num(standing, "collisionHeightM"),
            GimbalPitchMinDeg: Num(pitch, "minDeg"),
            GimbalPitchMaxDeg: Num(pitch, "maxDeg"),
            GimbalYawOffsetGltf: ToGltf(Vec(yaw, "offsetMj")),
            GimbalPitchOffsetGltf: ToGltf(Vec(pitch, "offsetMj")),
            FpvCameraLocalGltf: ToGltf(Vector3.Transform(fpv.LocalPositionMj, sightRot)),
            FpvFovDeg: Num(fpvObj, "fovDeg"),
            TpvDistanceM: Num(tpv, "distanceM"),
            TpvHeightOffsetM: Num(tpv, "heightOffsetM"),
            TpvLookAheadHeightM: Num(tpv, "lookAheadHeightM"),
            TpvFovDeg: Num(tpv, "fovDeg"),
            DirectDrive: drive)
        {
            DirectoryPath = directory,
            ChassisSummaryKey = root.TryGetProperty("chassisSummaryKey", out _) ? Text(root, "chassisSummaryKey") : id,
            SortOrder = root.TryGetProperty("sortOrder", out var order) ? order.GetInt32() : 100,
            YawJoint = Text(yaw, "joint"),
            PitchJoint = Text(pitch, "joint"),
            SyncJoints = sync,
            Kinematics = motion,
            ArmorMounts = armor,
            Muzzle = Mount(Field(slots, "muzzle"), "muzzle"),
            FpvMount = fpv,
            TpvMount = new("tpv", Text(tpv, "mountLink"), default, default),
            IndustrialCameras = ReadMounts("industrialCameras"),
            Lidars = ReadMounts("lidars"),
            Boards = boards
        };
    }

    private static McuBoardSpec[] ReadBoardsIfPresent(string ecuPath)
    {
        if (!File.Exists(ecuPath)) return [];
        using var doc = JsonDocument.Parse(File.ReadAllBytes(ecuPath));
        if (!doc.RootElement.TryGetProperty("boards", out var boardsEl) || boardsEl.ValueKind != JsonValueKind.Array)
            return [];

        var list = new List<McuBoardSpec>();
        foreach (var b in boardsEl.EnumerateArray())
        {
            var id = Text(b, "boardId");
            var displayNameKey = b.TryGetProperty("displayNameKey", out var dn) && dn.ValueKind == JsonValueKind.String
                ? dn.GetString()! : id;
            var boardModelKey = b.TryGetProperty("boardModelKey", out var bm) && bm.ValueKind == JsonValueKind.String
                ? bm.GetString()! : Text(b, "type");
            list.Add(new McuBoardSpec(id, displayNameKey, boardModelKey));
        }
        return list.ToArray();
    }

    private static JsonElement Field(JsonElement obj, string key) =>
        obj.TryGetProperty(key, out var val) ? val : throw new InvalidDataException($"Missing field '{key}'.");

    private static string Text(JsonElement obj, string key) =>
        Field(obj, key).GetString() ?? throw new InvalidDataException($"Invalid string '{key}'.");

    private static float Num(JsonElement obj, string key) => Field(obj, key).GetSingle();

    private static string[] Names(JsonElement obj, string key) =>
        Field(obj, key).EnumerateArray().Select(e => e.GetString() ?? string.Empty).ToArray();

    private static Vector3 Vec(JsonElement obj, string key)
    {
        var a = Field(obj, key);
        return new Vector3(a[0].GetSingle(), a[1].GetSingle(), a[2].GetSingle());
    }

    private static RobotMount Mount(JsonElement obj, string id)
    {
        var pose = Field(obj, "localPose");
        return new(id, Text(obj, "mountLink"), Vec(pose, "xyz"),
            pose.TryGetProperty("rpyDeg", out _) ? Vec(pose, "rpyDeg") : default);
    }
}
