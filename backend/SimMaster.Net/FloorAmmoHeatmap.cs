namespace SimMaster.Net;

public sealed class FloorAmmoHeatmap
{
    public const int Width = 28;
    public const int Height = 15;
    public const int CellCount = Width * Height;
    private readonly byte[] _cells = new byte[CellCount];

    public ReadOnlySpan<byte> Cells => _cells;

    public byte this[int x, int y]
    {
        get => _cells[GetIndex(x, y)];
        set => _cells[GetIndex(x, y)] = value;
    }

    public byte[] ToArray() => _cells.ToArray();

    public void Add(int x, int y, int count = 1)
    {
        var index = GetIndex(x, y);
        _cells[index] = (byte)Math.Min(byte.MaxValue, _cells[index] + Math.Max(0, count));
    }

    public static FloorAmmoHeatmap FromBytes(ReadOnlySpan<byte> bytes)
    {
        if (bytes.Length != CellCount)
            throw new ArgumentException($"Floor ammo heatmap requires exactly {CellCount} bytes.", nameof(bytes));
        var heatmap = new FloorAmmoHeatmap();
        bytes.CopyTo(heatmap._cells);
        return heatmap;
    }

    private static int GetIndex(int x, int y)
    {
        if ((uint)x >= Width || (uint)y >= Height)
            throw new ArgumentOutOfRangeException($"Cell ({x}, {y}) is outside the 28x15 heatmap.");
        return y * Width + x;
    }
}
