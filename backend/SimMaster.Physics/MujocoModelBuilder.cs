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
/// Builds the unified composite MJCF model (arena terrain + dynamic props + 10 robot slots)
/// from assets/arenas/&lt;arena&gt;/physics/arena.xml and an ordered set of robot prototypes,
/// and caches compiled binary models in cache/physics/&lt;arena&gt;.mjb tracked via cache/manifest.json.
/// </summary>
public static unsafe class MujocoModelBuilder
{
    public const int MaxRobotSlots = 10;
    public const string BuilderSchemaVersion = "SimMaster-MuJoCo-Composite-v12";

    public static MujocoLoadedModel LoadOrCompileArena(
        ArenaMapId mapId,
        string? arenaXmlPath,
        string? robotXmlPath,
        string? cacheDir = null) =>
        LoadComposite(mapId, arenaXmlPath, Enumerable.Repeat(robotXmlPath, MaxRobotSlots).ToArray(), cacheDir);

    internal static MujocoLoadedModel LoadComposite(ArenaMapId mapId, string? arenaXmlPath,
        IReadOnlyList<string?> robotFiles, string? cacheDir)
    {
        MujocoNative.EnsureResolverRegistered();
        MujocoNative.VerifyAbiVersion();

        var sw = Stopwatch.StartNew();
        var arenaId = ArenaMapMetadata.GetArenaIdString(mapId);
        var effectiveArenaXml = !string.IsNullOrWhiteSpace(arenaXmlPath) && File.Exists(arenaXmlPath)
            ? Path.GetFullPath(arenaXmlPath)
            : null;
        var prototypes = robotFiles.Distinct().ToArray();
        var layout = robotFiles.Select(file => Array.IndexOf(prototypes, file)).ToArray();
        var sourceSha = ComputeCompositeSourceSha256(mapId, effectiveArenaXml, prototypes, layout);
        var engineVer = $"{MujocoNative.EngineVersionTag}|{BuilderSchemaVersion}";
        var hwFingerprint = MujocoNative.GetVersionFingerprint();
        var cacheName = prototypes.Length == 1 && (prototypes[0] is null ||
            Directory.GetParent(prototypes[0]!)?.Parent?.Name == RobotVehicleCatalog.DefaultPackageId)
            ? arenaId : $"{arenaId}-{sourceSha[..16]}";
        var manifestKey = $"physics/{cacheName}";
        var relMjbPath = $"{manifestKey}.mjb";

        CacheManifestStore? manifest = null;
        string? mjbFullPath = null;
        if (!string.IsNullOrWhiteSpace(cacheDir))
        {
            // Entering an arena must not queue behind a renderer flushing its PSO cache.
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
                Trace.TraceWarning($"MuJoCo cache read skipped: {ex.Message}");
            }
        }

        var compositeDoc = BuildCompositeDocument(mapId, effectiveArenaXml, prototypes, layout);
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
                Trace.TraceWarning($"MuJoCo cache write skipped: {error.Message}");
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
            AddBuffer(vfs, "arena.xml", Encoding.UTF8.GetBytes(document.ToString(SaveOptions.DisableFormatting)));
            var error = stackalloc byte[1024];
            error[0] = 0;
            var model = MujocoNative.mj_loadXML("arena.xml", vfs, error, 1024);
            if (model != 0) return model;
            var message = Marshal.PtrToStringUTF8((nint)error);
            throw new InvalidOperationException($"MuJoCo mj_loadXML failed for arena '{arenaId}': {message}");
        }
        finally
        {
            MujocoNative.mj_deleteVFS(vfs);
        }
    }

    private static string ComputeCompositeSourceSha256(ArenaMapId mapId, string? arenaXmlPath,
        string?[] prototypes, int[] layout)
    {
        var files = new List<string>();
        if (!string.IsNullOrWhiteSpace(arenaXmlPath) && File.Exists(arenaXmlPath))
        {
            files.Add(arenaXmlPath);
            var props = Path.Combine(Path.GetDirectoryName(arenaXmlPath)!, "props.xml");
            if (File.Exists(props)) files.Add(props);
        }
        foreach (var file in prototypes)
        {
            if (file is null) continue;
            files.Add(file);
            var directory = Path.GetDirectoryName(Path.GetFullPath(file))!;
            var xml = XElement.Load(file);
            foreach (var mesh in xml.Elements("asset").Elements("mesh").Attributes("file"))
                files.Add(RobotPackageValidator.ResolveFile(directory, mesh.Value));
        }

        using var sha = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var signature = $"{BuilderSchemaVersion}|{mapId}|slots={string.Join(',', layout)}|builtIn={Array.IndexOf(prototypes, null)}";
        sha.AppendData(Encoding.UTF8.GetBytes(signature));
        foreach (var file in files)
        {
            var tag = Encoding.UTF8.GetBytes(Path.GetFileName(file) + ":");
            sha.AppendData(tag);
            var fileHash = CacheManifestStore.ComputeFileSha256(file);
            sha.AppendData(Encoding.UTF8.GetBytes(fileHash + "\n"));
        }
        return Convert.ToHexString(sha.GetHashAndReset()).ToLowerInvariant();
    }

    private static XDocument BuildCompositeDocument(ArenaMapId mapId, string? arenaXmlPath,
        string?[] prototypes, int[] layout)
    {
        XDocument arenaDoc;
        if (!string.IsNullOrWhiteSpace(arenaXmlPath))
        {
            arenaDoc = XDocument.Load(arenaXmlPath);
            // The combined arena is compiled in a memory VFS without a filesystem base path.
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
        root.SetAttributeValue("model", $"simmaster_composite_{ArenaMapMetadata.GetArenaIdString(mapId)}");

        // Compiler: use radians + autolimits; drop meshdir so absolute STL paths resolve cleanly
        var compiler = root.Element("compiler");
        if (compiler is null)
        {
            compiler = new XElement("compiler");
            root.AddFirst(compiler);
        }
        compiler.SetAttributeValue("angle", "radian");
        compiler.SetAttributeValue("autolimits", "true");
        compiler.Attribute("meshdir")?.Remove();

        // Option: fast 400 Hz (0.0025s) implicitfast + Newton solver (great stability & <0.1ms/step)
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
        EnsureChild(option, "flag").SetAttributeValue("sleep", "enable");

        // Ensure <size> has generous contact & constraint buffers for 10 robots + complex terrain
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

        // Resolve any relative mesh paths that existed in arena.xml
        if (!string.IsNullOrWhiteSpace(arenaXmlPath))
        {
            var arenaDir = Path.GetDirectoryName(arenaXmlPath)!;
            foreach (var mesh in asset.Elements("mesh"))
            {
                var fileAttr = mesh.Attribute("file");
                if (fileAttr is not null && !Path.IsPathRooted(fileAttr.Value))
                {
                    var abs = Path.GetFullPath(Path.Combine(arenaDir, fileAttr.Value));
                    fileAttr.Value = abs.Replace('\\', '/');
                }
            }
        }

        var robots = new List<XElement>();
        foreach (var path in prototypes)
        {
            var robot = path is null ? FallbackRobot() : XElement.Load(path);
            var prefix = $"prototype{robots.Count}_";
            // A single MuJoCo model has one mesh namespace. Share each prototype's
            // meshes across its slots, including when teams use the same STL names.
            foreach (var mesh in robot.Elements("asset").Elements("mesh"))
            {
                var copy = new XElement(mesh);
                PrefixAttr(copy, "name", prefix);
                var relative = (string?)mesh.Attribute("file") ?? "";
                copy.SetAttributeValue("file", RobotPackageValidator.ResolveFile(Path.GetDirectoryName(Path.GetFullPath(path!))!, relative));
                asset.Add(copy);
            }
            foreach (var geom in robot.Descendants("geom")) PrefixAttr(geom, "mesh", prefix);
            robot.Descendants("camera").Remove();
            // MultiCCD is a model-wide setting. A request to disable it wins for mixed lineups.
            if ((string?)robot.Element("option")?.Element("flag")?.Attribute("multiccd") == "disable")
                EnsureChild(option, "flag").SetAttributeValue("multiccd", "disable");
            robots.Add(robot);
        }

        for (var i = 0; i < layout.Length; i++)
        {
            var robot = robots[layout[i]];
            var prefix = $"r{i}_";
            var body = robot.Element("worldbody")?.Element("body") ?? throw new InvalidDataException("Missing robot root body.");
            var clone = CloneAndPrefixRobotBody(body, prefix, 40.0 + i * 3.0);
            clone.SetAttributeValue("sleep", "init");
            worldbody.Add(clone);
            foreach (var section in new[] { "contact", "equality", "tendon", "actuator" })
            foreach (var entry in robot.Elements(section).Elements())
            {
                var copy = new XElement(entry);
                foreach (var attr in copy.DescendantsAndSelf().Attributes())
                    if (attr.Name.LocalName is "name" or "body1" or "body2" or "joint" or "joint1" or "joint2"
                        or "geom" or "geom1" or "geom2" or "site" or "site1" or "site2" or "tendon" or "tendon1" or "tendon2")
                        attr.Value = prefix + attr.Value;
                EnsureChild(root, section).Add(copy);
            }
        }
        return arenaDoc;
    }

    private static XElement CloneAndPrefixRobotBody(XElement template, string prefix, double parkedZ)
    {
        var clone = new XElement(template);
        clone.SetAttributeValue("pos", $"0 0 {parkedZ.ToString("F3", CultureInfo.InvariantCulture)}");

        foreach (var el in clone.DescendantsAndSelf())
        {
            var tag = el.Name.LocalName;
            if (tag is "body" or "joint" or "freejoint" or "geom" or "site")
                PrefixAttr(el, "name", prefix);

            if (tag == "geom")
            {
                // Bodies need a broad-phase mask at compilation. The live slot
                // updates its geom masks on spawn and parking.
                el.SetAttributeValue("group", el.Parent == clone ? "2" : "3");
                el.SetAttributeValue("contype", "2");
                el.SetAttributeValue("conaffinity", "3");
                el.SetAttributeValue("priority", "1");
                el.Attribute("material")?.Remove();
            }
        }

        // Keep a solid chassis for misses between plates. This ray proxy never contributes mass or contacts.
        clone.Add(new XElement("geom", new XAttribute("name", prefix + "chassis_ray"),
            new XAttribute("type", "box"), new XAttribute("size", "0.195 0.17 0.075"),
            new XAttribute("group", "4"), new XAttribute("mass", "0"),
            new XAttribute("contype", "0"), new XAttribute("conaffinity", "0")));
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
                        new XAttribute("name", "floor"),
                        new XAttribute("type", "plane"),
                        new XAttribute("pos", "0 0 0"),
                        new XAttribute("size", "0 0 0.1"),
                        new XAttribute("contype", "1"),
                        new XAttribute("conaffinity", "2"),
                        new XAttribute("friction", "1.0 0.01 0.002"),
                        new XAttribute("solref", "0.008 1.2"),
                        new XAttribute("solimp", "0.90 0.95 0.002")))));
    }

    private static XElement FallbackRobot()
    {
        // The packaged XML remains the only joint declaration even in a build
        // without the optional mesh assets. Keep primitive guards and wheel shapes.
        using var stream = typeof(MujocoModelBuilder).Assembly.GetManifestResourceStream("SimMaster.defaultRobot.xml")!;
        var robot = XElement.Load(stream);
        robot.Elements("asset").Remove();
        robot.Descendants("geom").Where(geom => geom.Attribute("mesh") != null).Remove();
        return robot;
    }
}
