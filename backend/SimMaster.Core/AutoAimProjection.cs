namespace SimMaster.Core;

/// <summary>4:3 sensor field expressed in camera space, clipped to the visible viewport.</summary>
public readonly record struct AutoAimProjection(float HalfHorizontalTan, float HalfVerticalTan, double WidthRatio, double HeightRatio)
{
    public static AutoAimProjection Create(float halfHorizontalRadians, float cameraVerticalDeg, double aspect)
    {
        var aimX = MathF.Tan(halfHorizontalRadians);
        var aimY = .75f * aimX;
        var screenY = MathF.Tan(cameraVerticalDeg * MathF.PI / 360);
        var screenX = screenY * (float)aspect;
        return new(Math.Min(aimX, screenX), Math.Min(aimY, screenY),
            Math.Clamp(aimX / screenX, 0, 1), Math.Clamp(aimY / screenY, 0, 1));
    }
}
