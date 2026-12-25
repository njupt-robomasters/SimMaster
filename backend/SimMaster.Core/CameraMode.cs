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

public readonly record struct SimRenderCameraPose(
    float EyeX,
    float EyeY,
    float EyeZ,
    float YawRad,
    float PitchRad,
    float FovDeg);
