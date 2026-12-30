using SimMaster.Core;
using SimMaster.Core.Platform;

namespace SimMaster.Mcu;

public sealed class BoardStorage
{
    private readonly McuBoard board;
    internal string DirectoryPath { get; }
    public string OverridePath => Path.Combine(DirectoryPath, "firmware.elf");
    public string FirmwarePath => File.Exists(OverridePath) ? OverridePath : board.FactoryElf;
    public bool HasUserFirmware => File.Exists(OverridePath);

    public BoardStorage(string configDir, string profileId, McuBoard board)
    {
        CheckId(profileId);
        CheckId(board.BoardId);
        this.board = board;
        DirectoryPath = Path.Combine(EnginePackage.UserDataDir(configDir), "robots", profileId, "boards", board.BoardId);
    }

    private static void CheckId(string id)
    {
        if (string.IsNullOrWhiteSpace(id) || id.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('_' or '-')))
            throw new ArgumentException("Invalid robot or board ID.", nameof(id));
    }

    // A running robot owns the storage until its child exits. The SWD path
    // programs through that child, so a second client cannot race the owner.
    internal FileStream Acquire()
    {
        Directory.CreateDirectory(DirectoryPath);
        return new FileStream(Path.Combine(DirectoryPath, ".lock"), FileMode.OpenOrCreate,
            FileAccess.ReadWrite, FileShare.None, 1, FileOptions.DeleteOnClose);
    }

    internal void ImportFirmware(string elfPath)
    {
        var data = File.ReadAllBytes(elfPath);
        var image = new FlashImage(board.Profile);
        image.OverlayElf(data);
        using var lease = Acquire();
        FlashImage.ReplaceFile(OverridePath, data);
    }

    public void RestoreDefaultFirmware()
    {
        using var lease = Acquire();
        var image = new FlashImage(board.Profile);
        image.OverlayElf(File.ReadAllBytes(board.FactoryElf));
        File.Delete(OverridePath);
    }

    public void ClearStorage()
    {
        using var lease = Acquire();
        FlashImage.ClearStorage(Path.Combine(DirectoryPath, "flash_nv.bin"), Path.Combine(DirectoryPath, "w25q64.bin"));
    }

    internal byte[] BuildImage()
    {
        var image = new FlashImage(board.Profile);
        image.Restore(Path.Combine(DirectoryPath, "flash_nv.bin"));
        image.OverlayElf(File.ReadAllBytes(FirmwarePath));
        return image.Bytes;
    }
}
