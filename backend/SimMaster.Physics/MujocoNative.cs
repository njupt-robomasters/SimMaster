using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using SimMaster.Core;
using SimMaster.Core.Platform;

namespace SimMaster.Physics;

/// <summary>
/// Cross-platform .NET 8 P/Invoke bindings to the official Apache-2.0 MuJoCo 3.17.0 C library
/// for the ultra-thin single-robot MCU HIL physics kernel.
/// Struct offsets match the official 64-bit headers on Windows x64, Linux x64 and macOS arm64.
/// </summary>
public static unsafe partial class MujocoNative
{
    public const string LibraryName = "mujoco";
    public const int ExpectedHeaderVersion = 3017000;
    public const string EngineVersionTag = "mujoco-3.17.0";

    // mjtObj enum values (MuJoCo 3.17.0 mjtype.h)
    public const int ObjBody = 1;
    public const int ObjXBody = 2;
    public const int ObjJoint = 3;
    public const int ObjGeom = 5;
    public const int ObjTendon = 18;
    public const int ObjActuator = 19;

    // Verified against the native SDK by scripts/verify-mujoco-abi.mjs.
    public const int SizeOfModel = 5680;
    public const int OffModelNq = 0;                 // int64 (mjtSize)
    public const int OffModelNv = 8;                 // int64
    public const int OffModelNu = 16;                // int64
    public const int OffModelNBody = 48;             // int64
    public const int OffModelNJnt = 88;              // int64
    public const int OffModelNGeom = 136;            // int64
    public const int OffModelNMocap = 568;           // int64
    public const int OffModelOptTimestep = 792;      // double
    public const int OffModelBodyParentId = 1808;    // int*
    public const int OffModelBodyRootId = 1816;      // int*
    public const int OffModelBodyMocapId = 1832;     // int*
    public const int OffModelBodyMass = 1944;        // double*
    public const int OffModelJntQposAdr = 2112;      // int*
    public const int OffModelJntDofAdr = 2120;       // int*
    public const int OffModelJntBodyId = 2128;       // int*
    public const int OffModelJntRange = 2224;        // double* (2*njnt)
    public const int OffModelGeomContype = 2424;     // int*
    public const int OffModelGeomConaffinity = 2432; // int*
    public const int OffModelGeomBodyId = 2448;      // int*
    public const int OffModelGeomSize = 2528;        // double* (3*ngeom)
    public const int OffModelGeomAabb = 2536;        // double* (6*ngeom: center, half-size)
    public const int OffModelGeomRbound = 2544;      // double* (ngeom)
    public const int OffModelGeomFriction = 2568;    // double* (3*ngeom)
    public const int OffModelActuatorTrnId = 4832;   // int* (2*nu)
    public const int OffModelActuatorCtrlLimited = 4984; // mjtBool* (nu)

    public const int SizeOfData = 162104;
    public const int OffDataNCon = 160560;           // int32
    public const int OffDataTime = 160648;           // double
    public const int OffDataQpos = 160688;           // double*
    public const int OffDataQvel = 160696;           // double*
    public const int OffDataQaccWarmstart = 160720;  // double* (nv)
    public const int OffDataCtrl = 160736;           // double*
    public const int OffDataMocapPos = 160768;       // double* (3*nmocap)
    public const int OffDataMocapQuat = 160776;      // double* (4*nmocap: w,x,y,z)
    public const int OffDataXpos = 160840;           // double* (3*nbody)
    public const int OffDataXquat = 160848;          // double* (4*nbody: w,x,y,z)
    public const int OffDataXmat = 160856;           // double* (9*nbody row-major)
    public const int OffDataContact = 161472;        // mjContact*

    public const int SizeOfContact = 584;
    public const int OffContactDist = 0;             // double
    public const int OffContactFrame = 32;           // double[9] (first 3 = contact normal geom1 -> geom2)
    public const int OffContactGeom1 = 532;          // int32
    public const int OffContactGeom2 = 536;          // int32

    private static int _resolverRegistered;
    private static string? _resolvedLibraryPath;

    public static string? ResolvedLibraryPath => _resolvedLibraryPath;

    static MujocoNative()
    {
        EnsureResolverRegistered();
    }

    public static void EnsureResolverRegistered()
    {
        if (Interlocked.Exchange(ref _resolverRegistered, 1) != 0)
            return;
        NativeLibrary.SetDllImportResolver(typeof(MujocoNative).Assembly, ResolveLibrary);
    }

    private static nint ResolveLibrary(string libraryName, Assembly assembly, DllImportSearchPath? searchPath)
    {
        if (!string.Equals(libraryName, LibraryName, StringComparison.OrdinalIgnoreCase))
            return nint.Zero;

        foreach (var candidate in EnumerateCandidateLibraryPaths())
        {
            if (File.Exists(candidate) && NativeLibrary.TryLoad(candidate, out var handle))
            {
                _resolvedLibraryPath = candidate;
                return handle;
            }
        }

        if (EnginePackage.IsStandalone(AppContext.BaseDirectory))
            throw new DllNotFoundException("Cannot load the bundled MuJoCo library from runtime/mujoco.");

        if (NativeLibrary.TryLoad(libraryName, assembly, searchPath, out var fallback))
        {
            _resolvedLibraryPath = libraryName;
            return fallback;
        }
        return nint.Zero;
    }

    public static IEnumerable<string> EnumerateCandidateLibraryPaths() =>
        EnumerateCandidateLibraryPaths(AppContext.BaseDirectory);

    public static IEnumerable<string> EnumerateCandidateLibraryPaths(string? appBaseDir)
    {
        var baseDir = string.IsNullOrWhiteSpace(appBaseDir) ? AppContext.BaseDirectory : appBaseDir;
        var normalizedBaseDir = Path.GetFullPath(baseDir)
            .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        var baseParent = string.IsNullOrEmpty(normalizedBaseDir)
            ? null
            : Directory.GetParent(normalizedBaseDir)?.FullName;
        var appRoot = UserDataPaths.ResolvePublishRoot(baseDir);
        var fileNames = PlatformServices.LibraryNames("mujoco", "3.17.0");
        if (EnginePackage.IsStandalone(appRoot))
        {
            foreach (var name in fileNames) yield return Path.Combine(appRoot, "runtime", "mujoco", name);
            yield break;
        }
        var repoRoot = AssetSlotLocator.FindRepoRoot(baseDir);
        var envOverride = Environment.GetEnvironmentVariable("SIMMASTER_MUJOCO_LIB");

        var seen = new HashSet<string>(PlatformServices.PathComparer);
        if (!string.IsNullOrWhiteSpace(envOverride))
        {
            var preferred = Path.GetFullPath(envOverride);
            seen.Add(preferred);
            yield return preferred;
        }

        var platformDir = PlatformServices.Name;

        var dirs = new List<string>
        {
            baseDir
        };
        if (!string.IsNullOrWhiteSpace(baseParent))
        {
            dirs.Add(Path.Combine(baseParent, "mujoco"));
        }
        dirs.Add(Path.Combine(appRoot, "runtime", "mujoco"));
        dirs.Add(Path.Combine(appRoot, "runtime", "app"));
        dirs.Add(Path.Combine(appRoot, "app"));
        dirs.Add(appRoot);
        if (!string.IsNullOrWhiteSpace(repoRoot))
        {
            dirs.Add(Path.Combine(repoRoot, "tools", platformDir, "mujoco"));
            dirs.Add(Path.Combine(repoRoot, "build", platformDir, "out", "runtime", "app"));
            dirs.Add(Path.Combine(repoRoot, "build", platformDir, "out", "app"));
        }

        foreach (var dir in dirs)
        {
            if (string.IsNullOrWhiteSpace(dir)) continue;
            var fullDir = Path.GetFullPath(dir);
            foreach (var name in fileNames)
            {
                var candidate = Path.Combine(fullDir, name);
                if (seen.Add(candidate)) yield return candidate;
            }
        }
    }

    public static void VerifyAbiVersion()
    {
        var ver = mj_version();
        if (ver != ExpectedHeaderVersion)
        {
            throw new InvalidOperationException(
                $"MuJoCo ABI version mismatch: expected {ExpectedHeaderVersion} ({EngineVersionTag}), loaded {ver} from '{_resolvedLibraryPath ?? LibraryName}'.");
        }
    }

    public static string GetVersionFingerprint()
    {
        var os = PlatformServices.LibraryPlatform;
        return $"{os}-{RuntimeInformation.OSArchitecture}-mj{mj_version()}";
    }

    [LibraryImport(LibraryName, EntryPoint = "mj_version")]
    public static partial int mj_version();

    [LibraryImport(LibraryName, EntryPoint = "mj_versionString")]
    public static partial byte* mj_versionString();

    [LibraryImport(LibraryName)]
    internal static partial void mj_defaultVFS(nint vfs);

    [LibraryImport(LibraryName)]
    internal static partial void mj_deleteVFS(nint vfs);

    [LibraryImport(LibraryName, StringMarshalling = StringMarshalling.Utf8)]
    internal static partial int mj_addBufferVFS(nint vfs, string name, byte* buffer, int length);

    [LibraryImport(LibraryName)]
    internal static partial long mj_sizeModel(nint model);

    [LibraryImport(LibraryName, EntryPoint = "mj_loadXML", StringMarshalling = StringMarshalling.Utf8)]
    public static partial nint mj_loadXML(string filename, nint vfs, byte* error, int errorSize);

    [LibraryImport(LibraryName, EntryPoint = "mj_loadModel", StringMarshalling = StringMarshalling.Utf8)]
    public static partial nint mj_loadModel(string filename, nint vfs);

    [LibraryImport(LibraryName, EntryPoint = "mj_saveModel", StringMarshalling = StringMarshalling.Utf8)]
    public static partial void mj_saveModel(nint model, string? filename, nint buffer, long bufferSize);

    [LibraryImport(LibraryName, EntryPoint = "mj_deleteModel")]
    public static partial void mj_deleteModel(nint model);

    [LibraryImport(LibraryName, EntryPoint = "mj_makeData")]
    public static partial nint mj_makeData(nint model);

    [LibraryImport(LibraryName, EntryPoint = "mj_resetData")]
    public static partial void mj_resetData(nint model, nint data);

    [LibraryImport(LibraryName, EntryPoint = "mj_deleteData")]
    public static partial void mj_deleteData(nint data);

    [LibraryImport(LibraryName, EntryPoint = "mj_objectVelocity")]
    public static partial void mj_objectVelocity(nint model, nint data, int type, int id, double* result, int local);

    [LibraryImport(LibraryName, EntryPoint = "mj_step")]
    public static partial void mj_step(nint model, nint data);

    [LibraryImport(LibraryName, EntryPoint = "mj_forward")]
    public static partial void mj_forward(nint model, nint data);

    [LibraryImport(LibraryName, EntryPoint = "mj_fwdPosition")]
    public static partial void mj_fwdPosition(nint model, nint data);

    [LibraryImport(LibraryName, EntryPoint = "mj_kinematics")]
    public static partial void mj_kinematics(nint model, nint data);

    [LibraryImport(LibraryName, EntryPoint = "mj_comPos")]
    public static partial void mj_comPos(nint model, nint data);

    [LibraryImport(LibraryName, EntryPoint = "mj_comVel")]
    public static partial void mj_comVel(nint model, nint data);

    [LibraryImport(LibraryName, EntryPoint = "mj_collision")]
    public static partial void mj_collision(nint model, nint data);

    [LibraryImport(LibraryName, EntryPoint = "mj_name2id", StringMarshalling = StringMarshalling.Utf8)]
    public static partial int mj_name2id(nint model, int objType, string name);

    [LibraryImport(LibraryName, EntryPoint = "mj_id2name")]
    public static partial nint mj_id2name(nint model, int objType, int id);

    [LibraryImport(LibraryName, EntryPoint = "mj_ray")]
    public static partial double mj_ray(
        nint model,
        nint data,
        double* pnt,
        double* vec,
        byte* geomgroup,
        byte flgStatic,
        int bodyExclude,
        int* geomId,
        double* normal);

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static long ReadInt64(nint basePtr, int byteOffset) => *(long*)((byte*)basePtr + byteOffset);

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static int ReadInt32(nint basePtr, int byteOffset) => *(int*)((byte*)basePtr + byteOffset);

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static double ReadDouble(nint basePtr, int byteOffset) => *(double*)((byte*)basePtr + byteOffset);

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static void WriteDouble(nint basePtr, int byteOffset, double value) => *(double*)((byte*)basePtr + byteOffset) = value;

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static double* ReadDoublePtr(nint basePtr, int byteOffset) => *(double**)((byte*)basePtr + byteOffset);

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static int* ReadInt32Ptr(nint basePtr, int byteOffset) => *(int**)((byte*)basePtr + byteOffset);

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public static byte* ReadBytePtr(nint basePtr, int byteOffset) => *(byte**)((byte*)basePtr + byteOffset);

    public static string GetVersionString()
    {
        var ptr = mj_versionString();
        return ptr is null ? EngineVersionTag : (Marshal.PtrToStringUTF8((nint)ptr) ?? EngineVersionTag);
    }
}
