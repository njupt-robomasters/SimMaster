namespace SimMaster.Core;

public enum CameraMode
{
    OrbitMenu,
    Fpv,
    Tpv,
    TopDown,
    Broadcast,
    FreeFly
}

public readonly record struct RenderCameraPose(
    float EyeX,
    float EyeY,
    float EyeZ,
    float YawRad,
    float PitchRad,
    float FovDeg);
