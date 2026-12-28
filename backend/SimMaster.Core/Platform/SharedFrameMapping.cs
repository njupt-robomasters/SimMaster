using System.IO.MemoryMappedFiles;

namespace SimMaster.Core.Platform;

internal static class SharedFrameMapping
{
    public static MemoryMappedFile Open(string name, long size, bool create = false)
    {
        if (OperatingSystem.IsWindows())
            return create ? MemoryMappedFile.CreateNew(name, size, MemoryMappedFileAccess.ReadWrite)
                : MemoryMappedFile.OpenExisting(name, MemoryMappedFileRights.Read);

        var path = UnixPath(name);
        var access = create ? MemoryMappedFileAccess.ReadWrite : MemoryMappedFileAccess.Read;
        var stream = new FileStream(path, create ? FileMode.CreateNew : FileMode.Open,
            create ? FileAccess.ReadWrite : FileAccess.Read, FileShare.ReadWrite);
        try
        {
            if (create) stream.SetLength(size);
            else if (stream.Length < size) throw new InvalidDataException("Truncated framebuffer mapping.");
            return MemoryMappedFile.CreateFromFile(stream, null, size, access, HandleInheritability.None, leaveOpen: false);
        }
        catch
        {
            stream.Dispose();
            if (create) File.Delete(path);
            throw;
        }
    }

    public static void Unlink(string name)
    {
        if (!OperatingSystem.IsWindows()) File.Delete(UnixPath(name));
    }

    private static string UnixPath(string name)
    {
        var leaf = name.TrimStart('/');
        if (leaf is "" or "." or ".." || leaf.Contains('/')) throw new InvalidDataException("Invalid POSIX shm name.");
        // Linux exposes POSIX shared memory as a filesystem. macOS has no
        // /dev/shm. Its local mapped-file transport uses the user temp directory.
        return Path.Combine(OperatingSystem.IsMacOS() ? Path.GetTempPath() : "/dev/shm", leaf);
    }
}
