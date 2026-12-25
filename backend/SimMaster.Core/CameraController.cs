using L = SimMaster.Core.LocalizationService;
using System.Numerics;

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

public sealed record ObservationAnchor(
    string Id,
    string Name,
    string Subtitle,
    Vector3 Position,
    float DefaultYawDeg,
    float DefaultPitchDeg,
    RobotSlotId RobotSlot = RobotSlotId.Spectator);

public sealed record CameraTelemetry(
    Vector3 Position,
    float YawDeg,
    float PitchDeg,
    CameraMode Mode,
    float FreeFlySpeed,
    string ActiveAnchorName,
    RobotSlotId AttachedRobotSlot,
    int AnchorIndex,
    int AnchorCount,
    bool IsMouseLookCaptured);

public readonly record struct SimRenderCameraPose(
    float EyeX,
    float EyeY,
    float EyeZ,
    float YawRad,
    float PitchRad,
    float FovDeg);

public static class CameraModeMetadata
{
    public static string GetDisplayName(CameraMode mode) => mode switch
    {
        CameraMode.OrbitMenu => L.Get("cameraController.OrbitPreview"),
        CameraMode.Fpv => L.Get("cameraController.1FirstPerson"),
        CameraMode.Tpv => L.Get("cameraController.2ThirdPerson"),
        CameraMode.Broadcast => L.Get("cameraController.3Broadcast"),
        CameraMode.TopDown => L.Get("cameraController.4Overhead"),
        CameraMode.FreeFly => L.Get("cameraController.5FreeFlight"),
        _ => mode.ToString()
    };

    /// <summary>
    /// Official RMUC 2027 7V7 coordinates aligned 1:1 with SimRender field.glb:
    /// Red base at +X (+11.61m), Blue base at -X (-11.61m), broadcast side at -Z looking +Z (Red left, Blue right).
    /// </summary>
    public static IReadOnlyList<ObservationAnchor> GetAnchorsForMap(ArenaMapId map) => map switch
    {
        ArenaMapId.Arena7v7 =>
        [
            new("r1", L.Get("cameraController.Red1Hero"), L.Get("cameraController.RedBaseHero1"), new Vector3(9.60f, 0.92f, -0.80f), 180f, -6f, RobotSlotId.Red1Heavy),
            new("r3", L.Get("cameraController.Red3Infantry"), L.Get("cameraController.RedBaseInfantry3"), new Vector3(9.50f, 0.78f, 0.90f), 180f, -6f, RobotSlotId.Red3Infantry),
            new("r4", L.Get("cameraController.Red4Infantry"), L.Get("cameraController.RedBaseInfantry4"), new Vector3(8.80f, 0.78f, -1.60f), 180f, -6f, RobotSlotId.Red4Infantry),
            new("r6", L.Get("cameraController.Red6Aerial"), L.Get("cameraController.RedHelipadAerial"), new Vector3(9.80f, 3.60f, 2.70f), -150f, -24f, RobotSlotId.Red6Aerial),
            new("r7", L.Get("cameraController.Red7Sentry"), L.Get("cameraController.RedBaseSentry7"), new Vector3(8.80f, 0.95f, 1.80f), 180f, -8f, RobotSlotId.Red7Sentry),
            new("b1", L.Get("cameraController.Blue1Hero"), L.Get("cameraController.BlueBaseHero1"), new Vector3(-9.60f, 0.92f, 0.80f), 0f, -6f, RobotSlotId.Blue1Heavy),
            new("b3", L.Get("cameraController.Blue3Infantry"), L.Get("cameraController.BlueBaseInfantry3"), new Vector3(-9.50f, 0.78f, -0.90f), 0f, -6f, RobotSlotId.Blue3Infantry),
            new("b4", L.Get("cameraController.Blue4Infantry"), L.Get("cameraController.BlueBaseInfantry4"), new Vector3(-8.80f, 0.78f, 1.60f), 0f, -6f, RobotSlotId.Blue4Infantry),
            new("b6", L.Get("cameraController.Blue6Aerial"), L.Get("cameraController.BlueHelipadAerial"), new Vector3(-9.80f, 3.60f, -2.70f), 30f, -24f, RobotSlotId.Blue6Aerial),
            new("b7", L.Get("cameraController.Blue7Sentry"), L.Get("cameraController.BlueBaseSentry7"), new Vector3(-8.80f, 0.95f, -1.80f), 0f, -8f, RobotSlotId.Blue7Sentry)
        ],
        ArenaMapId.Arena3v3 =>
        [
            new("r1", L.Get("cameraController.Red1Hero"), L.Get("cameraController.RedStartHero"), new Vector3(4.35f, 0.78f, 2.20f), 180f, -6f, RobotSlotId.Red1Heavy),
            new("r3", L.Get("cameraController.Red3Infantry"), L.Get("cameraController.RedStartInfantry3"), new Vector3(4.35f, 0.74f, 2.20f), 180f, -6f, RobotSlotId.Red3Infantry),
            new("r7", L.Get("cameraController.Red7Sentry"), L.Get("cameraController.RedHighGroundSentry"), new Vector3(2.3f, 0.88f, 0.2f), -174f, -8f, RobotSlotId.Red7Sentry),
            new("b1", L.Get("cameraController.Blue1Hero"), L.Get("cameraController.BlueStartHero"), new Vector3(-4.35f, 0.78f, -2.20f), 0f, -6f, RobotSlotId.Blue1Heavy),
            new("b3", L.Get("cameraController.Blue3Infantry"), L.Get("cameraController.BlueStartInfantry3"), new Vector3(-4.35f, 0.74f, -2.20f), 0f, -6f, RobotSlotId.Blue3Infantry),
            new("b7", L.Get("cameraController.Blue7Sentry"), L.Get("cameraController.BlueHighGroundSentry"), new Vector3(-2.3f, 0.88f, -0.2f), 6f, -8f, RobotSlotId.Blue7Sentry)
        ],
        ArenaMapId.Arena1v1 =>
        [
            new("r3", L.Get("cameraController.Red3Infantry"), L.Get("cameraController.RedCornerInfantry3"), new Vector3(1.55f, 0.72f, 1.55f), 180f, -6f, RobotSlotId.Red3Infantry),
            new("b3", L.Get("cameraController.Blue3Infantry"), L.Get("cameraController.BlueCornerInfantry3"), new Vector3(-1.55f, 0.72f, -1.55f), 0f, -6f, RobotSlotId.Blue3Infantry)
        ],
        _ =>
        [
            new("r3", L.Get("cameraController.Red3Infantry"), L.Get("cameraController.FlatArenaInfantry3"), new Vector3(2.0f, 0.74f, 0.0f), 180f, -6f, RobotSlotId.Red3Infantry),
            new("b3", L.Get("cameraController.Blue3Infantry"), L.Get("cameraController.OppositeSideBlueInfantry3"), new Vector3(-2.0f, 0.74f, 0.0f), 0f, -6f, RobotSlotId.Blue3Infantry),
            new("r1", L.Get("cameraController.Red1Hero"), L.Get("cameraController.OriginHero"), new Vector3(2.8f, 0.88f, 1.5f), 180f, -8f, RobotSlotId.Red1Heavy),
            new("b1", L.Get("cameraController.Blue1Hero"), L.Get("cameraController.OppositeSideBlueHero"), new Vector3(-2.8f, 0.88f, -1.5f), 0f, -8f, RobotSlotId.Blue1Heavy)
        ]
    };
}

/// <summary>
/// Official RoboMaster Student Client (12.0.0.213_Student) FPS-coupled mouse sensitivity model:
/// - Slider range 0..100 (default 36 => 0.36).
/// - Official 33ms un-accumulated single-frame sampling causes effective turn rate to scale with 60 / targetFps
///   (30 FPS = 2.0x, 60 FPS = 1.0x, 120 FPS = 0.5x).
/// - When hardware performance drops actualFps below targetFps, frame-drop compensation scales by (actualFps / targetFps)
///   so turning speed remains identical to hitting the configured targetFps smoothly.
/// </summary>
public readonly record struct OfficialSensitivityResult(
    double NormalizedSensitivity,
    double TargetFpsFactor,
    double RawActualFpsFactor,
    double FrameDropCompensation,
    double EffectiveDegPerPixel);

public static class OfficialMouseSensitivity
{
    public const int DefaultSliderValue = 36;
    public const float DefaultNormalized = 0.36f;
    public const double BaseDegPerPixelAt60Fps = 0.60;

    public static int NormalizeTargetFps(int targetFps) => targetFps > 0 ? Math.Clamp(targetFps, 24, 360) : 60;

    public static OfficialSensitivityResult Evaluate(int sensitivity0To100, int targetFps, double actualFps)
    {
        var norm = Math.Clamp(sensitivity0To100, 0, 100) / 100.0;
        var safeTarget = NormalizeTargetFps(targetFps);
        var targetFactor = 60.0 / safeTarget;
        var clampedActual = actualFps > 1.0 ? Math.Clamp(actualFps, 5.0, safeTarget) : safeTarget;
        var rawActualFactor = 60.0 / clampedActual;
        var dropComp = clampedActual < safeTarget ? (clampedActual / safeTarget) : 1.0;
        var effectiveFactor = rawActualFactor * dropComp;
        var degPerPx = BaseDegPerPixelAt60Fps * norm * effectiveFactor;
        return new OfficialSensitivityResult(norm, targetFactor, rawActualFactor, dropComp, degPerPx);
    }

    public static OfficialSensitivityResult EvaluateNormalized(float sensitivity0To1, int targetFps, double actualFps) =>
        Evaluate((int)Math.Round(Math.Clamp(sensitivity0To1, 0f, 1f) * 100f), targetFps, actualFps);
}

public sealed class ArenaCameraController
{
    private ArenaMapId _mapId = ArenaMapId.Arena7v7;
    private IReadOnlyList<ObservationAnchor> _anchors = CameraModeMetadata.GetAnchorsForMap(ArenaMapId.Arena7v7);
    private int _anchorIndex;

    private Vector3 _position = new(18.4f, 8.55f, -13.7f);
    private float _yawDeg = 140f;
    private float _pitchDeg = -22f;

    private Vector3 _anchorDynamicPos = new(9.6f, 0.92f, -0.6f);
    private float _tpvDistance = 4.6f;

    private Vector3 _topDownTarget = Vector3.Zero;
    private float _topDownHeight = 23f;
    private float _topDownYawDeg = 90f;
    private float _topDownPitchDeg = -85f;

    private Vector3 _broadcastTarget = new(0f, 0.35f, 0f);
    private float _broadcastDistance = 20.5f;
    private float _broadcastYawDeg = 90f;    // From -Z looking +Z: Red (+X) left, Blue (-X) right!
    private float _broadcastPitchDeg = -34f;

    private float _orbitAngleRad = -0.64f;
    private float _orbitRadiusScale = 1.0f;
    private float _orbitHeightScale = 1.0f;

    public CameraMode Mode { get; private set; } = CameraMode.OrbitMenu;
    public float FreeFlySpeed { get; private set; } = 8.5f;
    public float FieldOfViewDeg { get; set; } = 68f;
    public float MouseSensitivity { get; set; } = OfficialMouseSensitivity.DefaultNormalized;
    public int TargetFps { get; set; } = 60;
    public double ActualFps { get; set; } = 60.0;
    public bool IsMouseLookCaptured { get; set; }

    public Vector3 Position => _position;
    public float YawDeg => _yawDeg;
    public float PitchDeg => _pitchDeg;
    public ObservationAnchor ActiveAnchor => _anchors[Math.Clamp(_anchorIndex, 0, _anchors.Count - 1)];
    public IReadOnlyList<ObservationAnchor> Anchors => _anchors;
    public int AnchorIndex => _anchorIndex;
    public RobotSlotId? AttachedSlot { get; private set; }

    public void AttachToRobotSlot(RobotSlotId slot, bool switchToTpvIfFree = true)
    {
        for (var i = 0; i < _anchors.Count; i++)
        {
            if (_anchors[i].RobotSlot == slot)
            {
                if (switchToTpvIfFree && Mode is CameraMode.Broadcast or CameraMode.TopDown or CameraMode.FreeFly)
                    Mode = CameraMode.Tpv;
                SelectAnchor(i);
                AttachedSlot = slot;
                return;
            }
        }
    }

    public bool ReleaseAttachment()
    {
        if (!AttachedSlot.HasValue) return false;
        AttachedSlot = null;
        return true;
    }

    public ArenaCameraController()
    {
        ConfigureForMap(ArenaMapId.Arena7v7, CameraMode.OrbitMenu);
    }

    public void SetMenuChoreography(float radiusScale, float heightScale)
    {
        _orbitRadiusScale = Math.Clamp(radiusScale, 0.55f, 1.45f);
        _orbitHeightScale = Math.Clamp(heightScale, 0.55f, 1.55f);
    }

    public void ConfigureForMap(ArenaMapId mapId, CameraMode initialMode)
    {
        if (mapId != _mapId) Mode = CameraMode.OrbitMenu;
        _mapId = mapId;
        _anchors = CameraModeMetadata.GetAnchorsForMap(mapId);
        _anchorIndex = 0;
        _anchorDynamicPos = _anchors[0].Position;

        var (w, d) = ArenaMapMetadata.GetDimensions(mapId);
        _topDownTarget = Vector3.Zero;
        _topDownHeight = Math.Clamp(MathF.Max(w, d) * 0.84f, 5.0f, 42.0f);
        _topDownYawDeg = 90f;
        _topDownPitchDeg = -85f;

        _broadcastTarget = new Vector3(0f, 0.35f, 0f);
        _broadcastDistance = Math.Clamp(MathF.Max(w, d) * 0.74f, 6.0f, 34.0f);
        _broadcastYawDeg = 90f;
        _broadcastPitchDeg = -36f;

        SetMode(initialMode);
    }

    public void RecenterOnFocus()
    {
        var anchor = ActiveAnchor;
        _anchorDynamicPos = anchor.Position;
        var focus = new Vector3(0f, 0.45f, 0f);

        switch (Mode)
        {
            case CameraMode.Fpv:
                _position = _anchorDynamicPos with { Y = MathF.Max(0.65f, _anchorDynamicPos.Y) };
                _yawDeg = anchor.DefaultYawDeg;
                _pitchDeg = anchor.DefaultPitchDeg;
                break;
            case CameraMode.Tpv:
                _yawDeg = anchor.DefaultYawDeg;
                _pitchDeg = -18f;
                _tpvDistance = 4.6f;
                UpdateTpvPosition();
                break;
            case CameraMode.TopDown:
                _topDownTarget = Vector3.Zero;
                _topDownHeight = Math.Clamp(MathF.Max(ArenaMapMetadata.GetDimensions(_mapId).Width, ArenaMapMetadata.GetDimensions(_mapId).Depth) * 0.84f, 5.0f, 42.0f);
                UpdateTopDownPosition();
                break;
            case CameraMode.Broadcast:
                _broadcastTarget = focus;
                _broadcastDistance = Math.Clamp(MathF.Max(ArenaMapMetadata.GetDimensions(_mapId).Width, ArenaMapMetadata.GetDimensions(_mapId).Depth) * 0.74f, 6.0f, 34.0f);
                _broadcastYawDeg = 90f;
                _broadcastPitchDeg = -36f;
                UpdateBroadcastPosition();
                break;
            case CameraMode.FreeFly:
                _position = new Vector3(14.5f, 7.2f, -11.5f);
                LookAt(focus);
                break;
        }
    }

    public void LookAt(Vector3 target)
    {
        var dir = target - _position;
        if (dir.LengthSquared() < 1e-6f) return;
        dir = Vector3.Normalize(dir);
        _yawDeg = MathF.Atan2(dir.Z, dir.X) * (180f / MathF.PI);
        _pitchDeg = MathF.Asin(Math.Clamp(dir.Y, -0.99f, 0.99f)) * (180f / MathF.PI);
    }

    public void SetMode(CameraMode mode, SimRenderCameraPose? renderedPose = null)
    {
        if (mode == CameraMode.FreeFly && Mode != CameraMode.OrbitMenu)
        {
            if (Mode != CameraMode.FreeFly)
                SyncFreeFlyFromSimRenderPose(renderedPose ?? ToSimRenderPose());
            return;
        }

        Mode = mode;
        var (w, d) = ArenaMapMetadata.GetDimensions(_mapId);

        switch (mode)
        {
            case CameraMode.OrbitMenu:
                IsMouseLookCaptured = false;
                UpdateOrbitMenuPosition();
                break;
            case CameraMode.Fpv:
                _yawDeg = ActiveAnchor.DefaultYawDeg;
                _pitchDeg = ActiveAnchor.DefaultPitchDeg;
                _position = _anchorDynamicPos with { Y = MathF.Max(0.65f, _anchorDynamicPos.Y) };
                break;
            case CameraMode.Tpv:
                _yawDeg = ActiveAnchor.DefaultYawDeg;
                _pitchDeg = -18f;
                UpdateTpvPosition();
                break;
            case CameraMode.TopDown:
                IsMouseLookCaptured = false;
                _topDownTarget = Vector3.Zero;
                _topDownHeight = Math.Clamp(MathF.Max(w, d) * 0.84f, 5.0f, 42.0f);
                _yawDeg = _topDownYawDeg;
                _pitchDeg = _topDownPitchDeg;
                UpdateTopDownPosition();
                break;
            case CameraMode.Broadcast:
                IsMouseLookCaptured = false;
                _broadcastTarget = new Vector3(0f, 0.35f, 0f);
                _broadcastDistance = Math.Clamp(MathF.Max(w, d) * 0.74f, 6.0f, 34.0f);
                _broadcastYawDeg = 90f;
                _broadcastPitchDeg = -36f;
                UpdateBroadcastPosition();
                break;
            case CameraMode.FreeFly:
                ReleaseAttachment();
                IsMouseLookCaptured = false;
                _position = new Vector3(w * 0.42f, MathF.Max(5.2f, w * 0.24f), -d * 0.68f);
                LookAt(new Vector3(0f, 0.55f, 0f));
                break;
        }
    }

    public void SelectAnchor(int index)
    {
        if (_anchors.Count == 0) return;
        _anchorIndex = ((index % _anchors.Count) + _anchors.Count) % _anchors.Count;
        var anchor = ActiveAnchor;
        _anchorDynamicPos = anchor.Position;
        _yawDeg = anchor.DefaultYawDeg;
        _pitchDeg = anchor.DefaultPitchDeg;

        switch (Mode)
        {
            case CameraMode.Fpv: _position = _anchorDynamicPos; break;
            case CameraMode.Tpv: _pitchDeg = -18f; UpdateTpvPosition(); break;
            case CameraMode.Broadcast:
                _broadcastTarget = new Vector3(anchor.Position.X * 0.45f, 0.35f, anchor.Position.Z * 0.45f);
                UpdateBroadcastPosition();
                break;
            case CameraMode.FreeFly: _position = anchor.Position + new Vector3(0f, 1.8f, 0f); break;
            case CameraMode.TopDown:
                _topDownTarget = new Vector3(anchor.Position.X, 0f, anchor.Position.Z);
                UpdateTopDownPosition();
                break;
        }
    }

    public void SelectRobotSlot(RobotSlotId slot)
    {
        if (slot == RobotSlotId.Spectator) return;
        for (var i = 0; i < _anchors.Count; i++)
        {
            if (_anchors[i].RobotSlot == slot) { SelectAnchor(i); return; }
        }
    }

    public void CycleAnchor()
    {
        SelectAnchor(_anchorIndex + 1);
        AttachedSlot = ActiveAnchor.RobotSlot;
    }

    public CameraMode CycleMode(bool allowExtraCameras)
    {
        if (!allowExtraCameras) { SetMode(CameraMode.Fpv); return CameraMode.Fpv; }
        CameraMode[] order = [CameraMode.Fpv, CameraMode.Tpv, CameraMode.Broadcast, CameraMode.TopDown, CameraMode.FreeFly];
        var idx = Array.IndexOf(order, Mode);
        var next = idx < 0 ? order[0] : order[(idx + 1) % order.Length];
        SetMode(next);
        return next;
    }

    public void ApplyLookDelta(float deltaX, float deltaY)
    {
        if (Mode == CameraMode.OrbitMenu) return;
        var eval = OfficialMouseSensitivity.EvaluateNormalized(MouseSensitivity, TargetFps, ActualFps);
        var sens = (float)eval.EffectiveDegPerPixel;
        if (sens <= 1e-5f) return;
        if (Mode == CameraMode.TopDown)
        {
            _topDownYawDeg = WrapAngle(_topDownYawDeg + deltaX * sens * 0.6f);
            _topDownPitchDeg = Math.Clamp(_topDownPitchDeg - deltaY * sens * 0.4f, -89f, -40f);
            UpdateTopDownPosition();
            return;
        }
        if (Mode == CameraMode.Broadcast)
        {
            _broadcastYawDeg = WrapAngle(_broadcastYawDeg + deltaX * sens * 0.7f);
            _broadcastPitchDeg = Math.Clamp(_broadcastPitchDeg - deltaY * sens * 0.5f, -62f, -14f);
            UpdateBroadcastPosition();
            return;
        }
        _yawDeg = WrapAngle(_yawDeg + deltaX * sens);
        var pitchLimit = Mode == CameraMode.FreeFly ? 89f : 87f;
        _pitchDeg = Math.Clamp(_pitchDeg - deltaY * sens, -pitchLimit, pitchLimit);
        if (Mode == CameraMode.Tpv) UpdateTpvPosition();
    }

    public void ApplyTopDownPan(float deltaPixelX, float deltaPixelY)
    {
        if (Mode != CameraMode.TopDown) return;
        var panScale = _topDownHeight * 0.0018f;
        var yawRad = _topDownYawDeg * (MathF.PI / 180f);
        var forwardXZ = Vector3.Normalize(new Vector3(MathF.Cos(yawRad), 0f, MathF.Sin(yawRad)));
        var rightXZ = Vector3.Normalize(Vector3.Cross(forwardXZ, Vector3.UnitY));
        _topDownTarget -= rightXZ * (deltaPixelX * panScale);
        _topDownTarget += forwardXZ * (deltaPixelY * panScale);
        var (w, d) = ArenaMapMetadata.GetDimensions(_mapId);
        _topDownTarget.X = Math.Clamp(_topDownTarget.X, -w * 0.65f, w * 0.65f);
        _topDownTarget.Z = Math.Clamp(_topDownTarget.Z, -d * 0.65f, d * 0.65f);
        UpdateTopDownPosition();
    }

    public void ApplyScroll(float deltaY)
    {
        if (MathF.Abs(deltaY) < 0.001f) return;
        switch (Mode)
        {
            case CameraMode.TopDown:
                _topDownHeight = Math.Clamp(_topDownHeight - deltaY * 2.2f, 5f, 42f);
                UpdateTopDownPosition();
                break;
            case CameraMode.Broadcast:
                _broadcastDistance = Math.Clamp(_broadcastDistance - deltaY * 1.4f, 6.0f, 34.0f);
                UpdateBroadcastPosition();
                break;
            case CameraMode.Tpv:
                _tpvDistance = Math.Clamp(_tpvDistance - deltaY * 0.55f, 2.0f, 12.0f);
                UpdateTpvPosition();
                break;
        }
    }

    public void Update(float dtSeconds, float moveForward, float moveRight, float moveUp)
    {
        var dt = Math.Clamp(dtSeconds, 0.0001f, 0.1f);
        if (Mode == CameraMode.OrbitMenu)
        {
            _orbitAngleRad += dt * 0.08f;
            if (_orbitAngleRad > MathF.PI * 2f) _orbitAngleRad -= MathF.PI * 2f;
            UpdateOrbitMenuPosition();
            return;
        }

        var (w, d) = ArenaMapMetadata.GetDimensions(_mapId);
        var limitX = w * 1.35f;
        var limitZ = d * 1.65f;

        if (Mode == CameraMode.FreeFly)
        {
            var flatForward = GetFlatForwardVector();
            var flatRight = Vector3.Normalize(Vector3.Cross(flatForward, Vector3.UnitY));
            var horiz = flatForward * moveForward + flatRight * moveRight;
            if (horiz.LengthSquared() > 1f) horiz = Vector3.Normalize(horiz);
            // A mounted eye can be below the flight floor, and an overhead camera above the ceiling.
            // Allow a smooth return into bounds without snapping the inherited view on an idle tick.
            static float Move(float origin, float delta, float min, float max) =>
                Math.Clamp(origin + delta, MathF.Min(origin, min), MathF.Max(origin, max));
            var step = FreeFlySpeed * dt;
            _position.X = Move(_position.X, horiz.X * step, -limitX, limitX);
            _position.Y = Move(_position.Y, moveUp * 0.78f * step, 0.45f, 28.0f);
            _position.Z = Move(_position.Z, horiz.Z * step, -limitZ, limitZ);
            return;
        }

        if (Mode == CameraMode.TopDown)
        {
            var yawRad = _topDownYawDeg * (MathF.PI / 180f);
            var forwardXZ = Vector3.Normalize(new Vector3(MathF.Cos(yawRad), 0f, MathF.Sin(yawRad)));
            var rightXZ = Vector3.Normalize(Vector3.Cross(forwardXZ, Vector3.UnitY));
            var move = forwardXZ * moveForward + rightXZ * moveRight;
            if (move.LengthSquared() > 1f) move = Vector3.Normalize(move);
            _topDownTarget += move * (11f * dt);
            _topDownHeight = Math.Clamp(_topDownHeight + moveUp * (9f * dt), 5f, 48f);
            _topDownTarget.X = Math.Clamp(_topDownTarget.X, -w * 0.65f, w * 0.65f);
            _topDownTarget.Z = Math.Clamp(_topDownTarget.Z, -d * 0.65f, d * 0.65f);
            UpdateTopDownPosition();
            return;
        }

        if (Mode == CameraMode.Broadcast)
        {
            var yawRad = _broadcastYawDeg * (MathF.PI / 180f);
            var forwardXZ = Vector3.Normalize(new Vector3(MathF.Cos(yawRad), 0f, MathF.Sin(yawRad)));
            var rightXZ = Vector3.Normalize(Vector3.Cross(forwardXZ, Vector3.UnitY));
            var move = forwardXZ * moveForward + rightXZ * moveRight;
            if (move.LengthSquared() > 1f) move = Vector3.Normalize(move);
            _broadcastTarget += move * (9f * dt);
            _broadcastDistance = Math.Clamp(_broadcastDistance + moveUp * (8f * dt), 6.0f, 36.0f);
            _broadcastTarget.X = Math.Clamp(_broadcastTarget.X, -w * 0.45f, w * 0.45f);
            _broadcastTarget.Z = Math.Clamp(_broadcastTarget.Z, -d * 0.45f, d * 0.45f);
            UpdateBroadcastPosition();
            return;
        }

        var walkFwd = GetFlatForwardVector();
        var walkRight = Vector3.Normalize(Vector3.Cross(walkFwd, Vector3.UnitY));
        var delta = walkFwd * moveForward + walkRight * moveRight;
        if (delta.LengthSquared() > 1f) delta = Vector3.Normalize(delta);
        if (delta.LengthSquared() > 0.0001f)
        {
            _anchorDynamicPos += delta * (5.6f * dt);
            _anchorDynamicPos.X = Math.Clamp(_anchorDynamicPos.X, -w * 0.48f, w * 0.48f);
            _anchorDynamicPos.Z = Math.Clamp(_anchorDynamicPos.Z, -d * 0.48f, d * 0.48f);
        }

        if (Mode == CameraMode.Fpv)
        {
            _anchorDynamicPos.Y = Math.Clamp(_anchorDynamicPos.Y + moveUp * (3.5f * dt), 0.65f, 4.5f);
            _position = _anchorDynamicPos;
        }
        else
        {
            UpdateTpvPosition();
        }
    }

    public Vector3 GetForwardVector()
    {
        var yawRad = _yawDeg * (MathF.PI / 180f);
        var pitchRad = _pitchDeg * (MathF.PI / 180f);
        var cosPitch = MathF.Cos(pitchRad);
        return Vector3.Normalize(new Vector3(
            MathF.Cos(yawRad) * cosPitch,
            MathF.Sin(pitchRad),
            MathF.Sin(yawRad) * cosPitch));
    }

    public Vector3 GetFlatForwardVector()
    {
        var yawRad = _yawDeg * (MathF.PI / 180f);
        return Vector3.Normalize(new Vector3(MathF.Cos(yawRad), 0f, MathF.Sin(yawRad)));
    }

    /// <summary>
    /// Converts camera pose into SimRender's right-handed (yaw = atan2(fx, fz), pitch = asin(fy)) convention.
    /// </summary>
    public SimRenderCameraPose ToSimRenderPose()
    {
        var fwd = GetForwardVector();
        var simYaw = MathF.Atan2(fwd.X, fwd.Z);
        var simPitch = MathF.Asin(Math.Clamp(fwd.Y, -0.999f, 0.999f));
        return new SimRenderCameraPose(_position.X, _position.Y, _position.Z, simYaw, simPitch, FieldOfViewDeg);
    }

    public void SyncFreeFlyFromSimRenderPose(SimRenderCameraPose pose)
    {
        Mode = CameraMode.FreeFly;
        AttachedSlot = null;
        IsMouseLookCaptured = false;
        _position = new Vector3(pose.EyeX, pose.EyeY, pose.EyeZ);
        _yawDeg = WrapAngle(90f - pose.YawRad * (180f / MathF.PI));
        _pitchDeg = Math.Clamp(pose.PitchRad * (180f / MathF.PI), -89f, 89f);
        if (pose.FovDeg is >= 45f and <= 105f)
            FieldOfViewDeg = pose.FovDeg;
    }

    public void SyncRobotDrivenPose(Vector3 robotPos, float gimbalWorldYawRad, float gimbalPitchRad, Vector3 cameraEye)
    {
        _anchorDynamicPos = robotPos;
        _position = cameraEye;
        // Robot world yaw is CCW positive (+X -> -Z); CameraController yawDeg is CW positive (+X -> +Z)
        _yawDeg = WrapAngle(-gimbalWorldYawRad * (180f / MathF.PI));
        _pitchDeg = Math.Clamp(gimbalPitchRad * (180f / MathF.PI), -87f, 87f);
    }

    public CameraTelemetry GetTelemetry() => new(
        _position, _yawDeg, _pitchDeg, Mode, FreeFlySpeed,
        ActiveAnchor.Name, AttachedSlot ?? RobotSlotId.Spectator, _anchorIndex, _anchors.Count, IsMouseLookCaptured);

    private void UpdateOrbitMenuPosition()
    {
        var (w, d) = ArenaMapMetadata.GetDimensions(_mapId);
        var span = _mapId == ArenaMapId.LabFlat ? 14f : MathF.Max(w, d);
        var radius = Math.Clamp(span * 0.72f * _orbitRadiusScale, 4.2f, 24f);
        var height = Math.Clamp(span * 0.34f * _orbitHeightScale, 2.8f, 12.5f);

        _position = new Vector3(
            MathF.Cos(_orbitAngleRad) * radius,
            height,
            MathF.Sin(_orbitAngleRad) * radius * 0.78f);

        LookAt(new Vector3(_mapId == ArenaMapId.Arena7v7 ? 0.5f : 0f, 0.35f, 0f));
    }

    private void UpdateTpvPosition()
    {
        var forward = GetForwardVector();
        var lookTarget = _anchorDynamicPos + new Vector3(0f, 0.35f, 0f);
        _position = lookTarget - forward * _tpvDistance;
        if (_position.Y < 0.45f) _position.Y = 0.45f;
    }

    private void UpdateTopDownPosition()
    {
        _yawDeg = _topDownYawDeg;
        _pitchDeg = _topDownPitchDeg;
        var forward = GetForwardVector();
        var dist = _topDownHeight / MathF.Max(0.25f, -forward.Y);
        _position = _topDownTarget - forward * dist;
    }

    private void UpdateBroadcastPosition()
    {
        _yawDeg = _broadcastYawDeg;
        _pitchDeg = _broadcastPitchDeg;
        var forward = GetForwardVector();
        _position = _broadcastTarget - forward * _broadcastDistance;
        if (_position.Y < 2.2f) _position.Y = 2.2f;
    }

    private static float WrapAngle(float deg)
    {
        var r = deg % 360f;
        if (r > 180f) r -= 360f;
        if (r < -180f) r += 360f;
        return r;
    }
}
