using System.Security.Cryptography;
using System.Text;

namespace SimMaster.Net;

public sealed record RoomGroupCredential(string NetworkName, string NetworkSecret)
{
    public static RoomGroupCredential FromRoomCode(string roomCode)
    {
        if (roomCode is null || roomCode.Length != 6 || roomCode.Any(character => character is < '0' or > '9'))
            throw new ArgumentException("Room code must contain exactly six digits.", nameof(roomCode));

        var key = Encoding.UTF8.GetBytes("SimMaster-Net-v1");
        var payload = Encoding.UTF8.GetBytes(roomCode);
        var secret = Convert.ToHexString(HMACSHA256.HashData(key, payload)).ToLowerInvariant();
        return new RoomGroupCredential($"simmaster-v1-{roomCode}", secret);
    }
}

public static class RoomCode
{
    public static bool IsValid(string? value) => value is { Length: 6 } && value.All(character => character is >= '0' and <= '9');

    public static string Generate(Random? random = null)
    {
        random ??= Random.Shared;
        return random.Next(0, 1_000_000).ToString("D6", System.Globalization.CultureInfo.InvariantCulture);
    }
}
