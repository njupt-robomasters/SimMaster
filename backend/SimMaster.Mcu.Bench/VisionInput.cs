using System.Buffers.Binary;

// Test stimulus for the MiniPC vision protocol. The emulator treats these
// bytes as opaque CDC traffic and never depends on a firmware packet format.
internal static class VisionInput
{
    public static byte[] Encode(float yawDeg, float pitchDeg, float distanceM)
    {
        var payload = new byte[17];
        payload[0] = 0xa1;
        payload[1] = 1;
        payload[2] = 1;
        BinaryPrimitives.WriteSingleLittleEndian(payload.AsSpan(3), yawDeg);
        BinaryPrimitives.WriteSingleLittleEndian(payload.AsSpan(7), pitchDeg);
        BinaryPrimitives.WriteSingleLittleEndian(payload.AsSpan(11), distanceM);
        ushort crc = 0xffff;
        foreach (var value in payload.AsSpan(0, 15))
        {
            crc ^= value;
            for (int bit = 0; bit < 8; bit++)
                crc = (ushort)((crc >> 1) ^ ((crc & 1) == 0 ? 0 : 0xa001));
        }
        BinaryPrimitives.WriteUInt16LittleEndian(payload.AsSpan(15), crc);
        return payload;
    }
}
