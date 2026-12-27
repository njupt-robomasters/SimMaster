using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Xml.Linq;
using SimMaster.Core;

namespace SimMaster.Physics;

public sealed record MujocoLoadedModel(
    nint ModelPtr,
    ArenaMapId MapId,
    string ArenaId,
    bool LoadedFromCache,
    double LoadDurationMs,
    string? MjbCachePath,
    string SourceSha256);

/// <summary>
/// Compiles a lightweight single-robot HIL MJCF scene (shared arena terrain + optional 7v7 dynamic props +
/// 1 real articulated MCU robot + zero-DOF mocap obstacle proxies for remote robots) with .mjb binary caching.
/// </summary>
public static unsafe class MujocoModelBuilder
{
    public const int MaxRemoteProxies = 13;
    public const string BuilderSchemaVersion = "SimMaster-MuJoCo-SingleHil-v2";

    public static MujocoLoadedModel LoadSingleHil(
        ArenaMapId mapId,
        string? arenaXmlPath,
        string? robotXmlPath,
        string? cacheDir = null)
    {
        MujocoNative.EnsureResolverRegistered();
        MujocoNative.VerifyAbiVersion();

        var sw = Stopwatch.StartNew();
        var arenaId = ArenaMapMetadata.GetArenaIdString(mapId);
        var effectiveArenaXml = !string.IsNullOrWhiteSpace(arenaXmlPath) && File.Exists(arenaXmlPath)
            ? Path.GetFullPath(arenaXmlPath)
            : null;
        var effectiveRobotXml = !string.IsNullOrWhiteSpace(robotXmlPath) && File.Exists(robotXmlPath)
            ? Path.GetFullPath(robotXmlPath)
            : null;

        var sourceSha = ComputeSourceSha256(mapId, effectiveArenaXml, effectiveRobotXml);
        var engineVer = $"{MujocoNative.EngineVersionTag}|{BuilderSchemaVersion}";
        var hwFingerprint = MujocoNative.GetVersionFingerprint();
        var profileTag = effectiveRobotXml is null
            ? "builtin"
            : (Directory.GetParent(effectiveRobotXml)?.Parent?.Name ?? "robot");
        var manifestKey = $"physics/hil-{arenaId}-{profileTag}-{sourceSha[..16]}";
        var relMjbPath = $"{manifestKey}.mjb";

        CacheManifestStore? manifest = null;
        string? mjbFullPath = null;
        if (!string.IsNullOrWhiteSpace(cacheDir))
        {
            manifest = new CacheManifestStore(cacheDir, TimeSpan.FromMilliseconds(15));
            try
            {
                if (manifest.TryReadEntry(manifestKey, sourceSha, engineVer, hwFingerprint,
                    out var cachedMjbPath, out _, out var bytes))
                {
                    var cachedModel = LoadCachedModel(bytes);
                    if (cachedModel != nint.Zero)
                    {
                        sw.Stop();
                        return new MujocoLoadedModel(cachedModel, mapId, arenaId, LoadedFromCache: true,
                            LoadDurationMs: sw.Elapsed.TotalMilliseconds,
                            MjbCachePath: cachedMjbPath, SourceSha256: sourceSha);
                    }
                }
                mjbFullPath = manifest.ResolveCacheFilePath(relMjbPath);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                Trace.TraceWarning($"MuJoCo HIL cache read skipped: {ex.Message}");
            }
        }

        var compositeDoc = BuildSingleHilDocument(mapId, effectiveArenaXml, effectiveRobotXml);
        var modelPtr = CompileModel(compositeDoc, arenaId);
        if (mjbFullPath is not null && manifest is not null)
        {
            try
            {
                var bytes = new byte[checked((int)MujocoNative.mj_sizeModel(modelPtr))];
                fixed (byte* buffer = bytes)
                    MujocoNative.mj_saveModel(modelPtr, null, (nint)buffer, bytes.Length);
                manifest.RecordEntry(manifestKey, "physics", relMjbPath, sourceSha, engineVer, hwFingerprint, payload: bytes);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                Trace.TraceWarning($"MuJoCo HIL cache write skipped: {error.Message}");
            }
        }

        sw.Stop();
        return new MujocoLoadedModel(
            modelPtr, mapId, arenaId, LoadedFromCache: false,
            LoadDurationMs: sw.Elapsed.TotalMilliseconds,
            MjbCachePath: mjbFullPath, SourceSha256: sourceSha);
    }

    private static void AddBuffer(nint vfs, string name, byte[] bytes)
    {
        fixed (byte* buffer = bytes)
        {
            if (MujocoNative.mj_addBufferVFS(vfs, name, buffer, bytes.Length) != 0)
                throw new InvalidDataException($"MuJoCo VFS rejected {name}");
        }
    }

    private static nint LoadCachedModel(byte[] bytes)
    {
        nint impl = 0;
        var vfs = (nint)(&impl);
        MujocoNative.mj_defaultVFS(vfs);
        try
        {
            AddBuffer(vfs, "arena.mjb", bytes);
            return MujocoNative.mj_loadModel("arena.mjb", vfs);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidDataException)
        {
            return 0;
        }
        finally
        {
            MujocoNative.mj_deleteVFS(vfs);
        }
    }

    private static nint CompileModel(XDocument document, string arenaId)
    {
        nint impl = 0;
        var vfs = (nint)(&impl);
        MujocoNative.mj_defaultVFS(vfs);
        try
        {
            int index = 0;
            foreach (var file in document.Descendants("mesh").Attributes("file"))
            {
                var name = $"mesh{index++}.stl";
                AddBuffer(vfs, name, File.ReadAllBytes(file.Value));
                file.Value = name;
            }
            const string sceneFile = "mujoco.xml";
            AddBuffer(vfs, sceneFile, Encoding.UTF8.GetBytes(document.ToString(SaveOptions.DisableFormatting)));
            var error = stackalloc byte[1024];
            error[0] = 0;
            var model = MujocoNative.mj_loadXML(sceneFile, vfs, error, 1024);
            if (model != 0) return model;
            var message = Marshal.PtrToStringUTF8((nint)error);
            throw new InvalidOperationException($"MuJoCo mj_loadXML failed for HIL arena '{arenaId}': {message}");
        }
        finally
        {
            MujocoNative.mj_deleteVFS(vfs);
        }
    }

    private static string ComputeSourceSha256(ArenaMapId mapId, string? arenaXmlPath, string? robotXmlPath)
    {
        var files = new List<string>();
        if (!string.IsNullOrWhiteSpace(arenaXmlPath) && File.Exists(arenaXmlPath))
        {
            files.Add(arenaXmlPath);
            var props = Path.Combine(Path.GetDirectoryName(arenaXmlPath)!, "props.xml");
            if (File.Exists(props)) files.Add(props);
        }
        if (!string.IsNullOrWhiteSpace(robotXmlPath) && File.Exists(robotXmlPath))
        {
            files.Add(robotXmlPath);
            var directory = Path.GetDirectoryName(robotXmlPath)!;
            var xml = XElement.Load(robotXmlPath);
            foreach (var mesh in xml.Elements("asset").Elements("mesh").Attributes("file"))
                files.Add(RobotPackageValidator.ResolveFile(directory, mesh.Value));
        }

        using var sha = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var signature = $"{BuilderSchemaVersion}|{mapId}|proxies={MaxRemoteProxies}|builtIn={robotXmlPath is null}";
        sha.AppendData(Encoding.UTF8.GetBytes(signature));
        foreach (var file in files)
        {
            sha.AppendData(Encoding.UTF8.GetBytes(Path.GetFileName(file) + ":"));
            sha.AppendData(Encoding.UTF8.GetBytes(CacheManifestStore.ComputeFileSha256(file) + "\n"));
        }
        return Convert.ToHexString(sha.GetHashAndReset()).ToLowerInvariant();
    }

    private static XDocument BuildSingleHilDocument(ArenaMapId mapId, string? arenaXmlPath, string? robotXmlPath)
    {
        XDocument arenaDoc;
        if (!string.IsNullOrWhiteSpace(arenaXmlPath))
        {
            arenaDoc = XDocument.Load(arenaXmlPath);
            var include = arenaDoc.Root?.Elements("include").SingleOrDefault(e => (string?)e.Attribute("file") == "props.xml");
            if (include is not null)
            {
                var props = XElement.Load(Path.Combine(Path.GetDirectoryName(arenaXmlPath)!, "props.xml"));
                include.ReplaceWith(props.Elements());
            }
        }
        else
        {
            arenaDoc = CreateFallbackFlatArenaDoc(mapId);
        }

        var root = arenaDoc.Root ?? throw new InvalidDataException("Invalid arena MJCF root element.");
        root.SetAttributeValue("model", $"simmaster_hil_{ArenaMapMetadata.GetArenaIdString(mapId)}");

        var compiler = root.Element("compiler");
        if (compiler is null)
        {
            compiler = new XElement("compiler");
            root.AddFirst(compiler);
        }
        compiler.SetAttributeValue("angle", "radian");
        compiler.SetAttributeValue("autolimits", "true");
        compiler.Attribute("meshdir")?.Remove();

        // Match frontend MujocoDirectCore.ts solver parameters verbatim for <2 mm cross-end parity.
        var option = root.Element("option");
        if (option is null)
        {
            option = new XElement("option");
            compiler.AddAfterSelf(option);
        }
        option.SetAttributeValue("timestep", "0.0025");
        option.SetAttributeValue("gravity", "0 0 -9.81");
        option.SetAttributeValue("integrator", "implicitfast");
        option.SetAttributeValue("solver", "Newton");
        option.SetAttributeValue("iterations", "36");
        EnsureChild(option, "flag").SetAttributeValue("multiccd", "disable");

        var sizeEl = root.Element("size");
        if (sizeEl is null)
        {
            sizeEl = new XElement("size");
            option.AddAfterSelf(sizeEl);
        }
        sizeEl.SetAttributeValue("nconmax", "512");
        sizeEl.SetAttributeValue("njmax", "2048");

        var asset = EnsureChild(root, "asset");
        var worldbody = EnsureChild(root, "worldbody");
        EnsureChild(root, "contact");
        EnsureChild(root, "actuator");

        if (!string.IsNullOrWhiteSpace(arenaXmlPath))
        {
            var arenaDir = Path.GetDirectoryName(arenaXmlPath)!;
            foreach (var mesh in asset.Elements("mesh"))
            {
                var fileAttr = mesh.Attribute("file");
                if (fileAttr is not null && !Path.IsPathRooted(fileAttr.Value))
                    fileAttr.Value = Path.GetFullPath(Path.Combine(arenaDir, fileAttr.Value)).Replace('\\', '/');
            }
        }

        var robot = robotXmlPath is null ? FallbackRobot() : XElement.Load(robotXmlPath);
        const string meshPrefix = "hil_";
        const string robotPrefix = "r0_";

        if (robotXmlPath is not null)
        {
            var robotDir = Path.GetDirectoryName(robotXmlPath)!;
            foreach (var mesh in robot.Elements("asset").Elements("mesh"))
            {
                var copy = new XElement(mesh);
                PrefixAttr(copy, "name", meshPrefix);
                var relative = (string?)mesh.Attribute("file") ?? "";
                copy.SetAttributeValue("file", RobotPackageValidator.ResolveFile(robotDir, relative));
                asset.Add(copy);
            }
            foreach (var geom in robot.Descendants("geom")) PrefixAttr(geom, "mesh", meshPrefix);
        }
        robot.Descendants("camera").Remove();

        var body = robot.Element("worldbody")?.Element("body") ?? throw new InvalidDataException("Missing robot root body.");
        var robotBody = CloneAndPrefixSingleRobotBody(body, robotPrefix);
        worldbody.Add(robotBody);

        foreach (var section in new[] { "contact", "equality", "tendon", "actuator" })
        foreach (var entry in robot.Elements(section).Elements())
        {
            var copy = new XElement(entry);
            foreach (var attr in copy.DescendantsAndSelf().Attributes())
                if (attr.Name.LocalName is "name" or "body1" or "body2" or "joint" or "joint1" or "joint2"
                    or "geom" or "geom1" or "geom2" or "site" or "site1" or "site2" or "tendon" or "tendon1" or "tendon2")
                    attr.Value = robotPrefix + attr.Value;
            EnsureChild(root, section).Add(copy);
        }

        // Zero-DOF mocap obstacle proxies for 10-30 Hz remote robot pose injection (anti-invisible-wall collision).
        // Compile with non-zero broadphase masks so MuJoCo registers them in the collision table; runtime parks unused slots to 0/0.
        for (int i = 0; i < MaxRemoteProxies; i++)
        {
            var parkZ = (60.0 + i * 2.0).ToString("F1", CultureInfo.InvariantCulture);
            worldbody.Add(new XElement("body",
                new XAttribute("name", $"remote_{i}"),
                new XAttribute("mocap", "true"),
                new XAttribute("pos", $"0 0 {parkZ}"),
                new XElement("geom",
                    new XAttribute("name", $"remote_{i}_geom"),
                    new XAttribute("type", "cylinder"),
                    new XAttribute("size", "0.28 0.25"),
                    new XAttribute("contype", "4"),
                    new XAttribute("conaffinity", "2"),
                    new XAttribute("group", "2"),
                    new XAttribute("friction", "0.15 0.005 0.001"),
                    new XAttribute("solref", "0.006 1"),
                    new XAttribute("solimp", "0.95 0.99 0.001"))));
        }

        return arenaDoc;
    }

    private static XElement CloneAndPrefixSingleRobotBody(XElement template, string prefix)
    {
        var clone = new XElement(template);
        clone.SetAttributeValue("pos", "0 0 0.205");

        foreach (var el in clone.DescendantsAndSelf())
        {
            var tag = el.Name.LocalName;
            if (tag is "body" or "joint" or "freejoint" or "geom" or "site")
                PrefixAttr(el, "name", prefix);

            if (tag == "geom")
            {
                // Preserve the robot MJCF solref/solimp/friction/margin/group so native & WASM contacts align.
                // Bit 0 = arena, Bit 1 = local HIL robot, Bit 2 = remote mocap obstacles.
                el.SetAttributeValue("contype", "2");
                el.SetAttributeValue("conaffinity", "5");
                el.Attribute("material")?.Remove();
            }
        }
        return clone;
    }

    private static void PrefixAttr(XElement el, string attrName, string prefix)
    {
        var attr = el.Attribute(attrName);
        if (attr is not null && !string.IsNullOrEmpty(attr.Value))
            attr.Value = prefix + attr.Value;
    }

    private static XElement EnsureChild(XElement parent, string name)
    {
        var el = parent.Element(name);
        if (el is null)
        {
            el = new XElement(name);
            parent.Add(el);
        }
        return el;
    }

    private static XDocument CreateFallbackFlatArenaDoc(ArenaMapId mapId)
    {
        return new XDocument(
            new XElement("mujoco", new XAttribute("model", $"fallback_{ArenaMapMetadata.GetArenaIdString(mapId)}"),
                new XElement("compiler", new XAttribute("angle", "radian"), new XAttribute("autolimits", "true")),
                new XElement("option", new XAttribute("timestep", "0.0025"), new XAttribute("gravity", "0 0 -9.81"), new XAttribute("integrator", "implicitfast")),
                new XElement("worldbody",
                    new XElement("geom",
                        new XAttribute("name", "lab_floor"),
                        new XAttribute("type", "plane"),
                        new XAttribute("pos", "0 0 0"),
                        new XAttribute("size", "0 0 0.1"),
                        new XAttribute("contype", "1"),
                        new XAttribute("conaffinity", "2"),
                        new XAttribute("friction", "1.0 0.01 0.002"),
                        new XAttribute("solref", "0.008 1.2"),
                        new XAttribute("solimp", "0.9 0.95 0.002")))));
    }

    private static XElement FallbackRobot()
    {
        using var stream = typeof(MujocoModelBuilder).Assembly.GetManifestResourceStream("SimMaster.defaultRobot.mujoco.xml")!;
        var robot = XElement.Load(stream);
        robot.Elements("asset").Remove();
        robot.Descendants("geom").Where(geom => geom.Attribute("mesh") != null).Remove();
        return robot;
    }
}
