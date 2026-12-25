using L = SimMaster.Core.LocalizationService;
namespace SimMaster.Core;

public enum InputAction
{
    MoveForward,
    MoveBack,
    MoveLeft,
    MoveRight,
    MoveUp,
    MoveDown,
    RobotSpinCcw,
    RobotSpinCw,
    RobotJump,
    CameraFpv,
    CameraTpv,
    CameraBroadcast,
    CameraTopDown,
    CameraFreeFly,
    CycleSpectateTarget,
    RobotLegLow,
    RobotLegMiddle,
    RobotLegHigh,
    RobotFold,
    RobotUnfold
}

public sealed record KeyBindingDefinition(
    InputAction Action,
    string Category,
    string Label,
    string DefaultKey);

public sealed class KeyBindingProfile
{
    /// <summary>
    /// Global fixed hotkeys that are always active and cannot be rebound or overwritten (UI-1.2.2).
    /// </summary>
    public static readonly IReadOnlySet<string> ReservedFixedKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "Escape",
        "F11",
        "P"
    };

    public static IReadOnlyList<KeyBindingDefinition> Definitions => DefinitionsFor(false);

    private static IReadOnlyList<KeyBindingDefinition> DefinitionsFor(bool folding) =>
    [
        new(InputAction.MoveForward, L.Get("keyBindings.Movement"), L.Get("keyBindings.Forward"), "W"),
        new(InputAction.MoveBack, L.Get("keyBindings.Movement"), L.Get("keyBindings.Backward"), "S"),
        new(InputAction.MoveLeft, L.Get("keyBindings.Movement"), L.Get("keyBindings.StrafeLeft"), "A"),
        new(InputAction.MoveRight, L.Get("keyBindings.Movement"), L.Get("keyBindings.StrafeRight"), "D"),
        new(InputAction.MoveUp, L.Get("keyBindings.FreeCameraHeight"), L.Get("keyBindings.Ascend"), "LeftShift"),
        new(InputAction.MoveDown, L.Get("keyBindings.FreeCameraHeight"), L.Get("keyBindings.Descend"), "LeftCtrl"),
        new(InputAction.RobotSpinCcw, L.Get("keyBindings.RobotControls"), L.Get("keyBindings.SpinCcw"), "LeftShift"),
        new(InputAction.RobotSpinCw, L.Get("keyBindings.RobotControls"), L.Get("keyBindings.SpinCw"), "LeftCtrl"),
        .. RobotActions(folding),
        new(InputAction.CameraFpv, L.Get("keyBindings.Camera"), L.Get("keyBindings.FirstPerson"), "D1"),
        new(InputAction.CameraTpv, L.Get("keyBindings.Camera"), L.Get("keyBindings.ThirdPerson"), "D2"),
        new(InputAction.CameraBroadcast, L.Get("keyBindings.Camera"), L.Get("keyBindings.Broadcast"), "D3"),
        new(InputAction.CameraTopDown, L.Get("keyBindings.Camera"), L.Get("keyBindings.Overhead"), "D4"),
        new(InputAction.CameraFreeFly, L.Get("keyBindings.Camera"), L.Get("keyBindings.FreeFlight"), "D5"),
        new(InputAction.CycleSpectateTarget, L.Get("keyBindings.Camera"), L.Get("keyBindings.SwitchRobot"), "Tab")
    ];

    private static IEnumerable<KeyBindingDefinition> RobotActions(bool folding)
    {
        var category = L.Get("keyBindings.RobotControls");
        if (folding)
        {
            yield return new(InputAction.RobotFold, category, L.Get("keyBindings.Fold"), "E");
            yield return new(InputAction.RobotUnfold, category, L.Get("keyBindings.Unfold"), "Q");
            yield break;
        }
        yield return new(InputAction.RobotJump, category, L.Get("keyBindings.Jump"), "E");
        yield return new(InputAction.RobotLegLow, category, L.Get("keyBindings.LegLow"), "Z");
        yield return new(InputAction.RobotLegMiddle, category, L.Get("keyBindings.LegMiddle"), "X");
        yield return new(InputAction.RobotLegHigh, category, L.Get("keyBindings.LegHigh"), "C");
    }

    private readonly Dictionary<InputAction, string> _bindings = [];
    public bool Folding { get; }
    public int Count => _bindings.Count;

    public KeyBindingProfile(IDictionary<InputAction, string>? initial = null, string? profileId = null)
    {
        Folding = profileId is null
            ? initial?.ContainsKey(InputAction.RobotFold) == true || initial?.ContainsKey(InputAction.RobotUnfold) == true
            : RobotVehicleCatalog.Find(profileId)?.Descriptor.Kinematics.Fold is not null;
        ResetDefaults();

        if (initial is not null)
        {
            foreach (var (action, key) in initial)
            {
                if (_bindings.ContainsKey(action) && !string.IsNullOrWhiteSpace(key))
                {
                    var norm = NormalizeKeyToken(key);
                    if (!IsReservedFixedKey(norm))
                        _bindings[action] = norm;
                }
            }
            // Preserve user bindings when a new action's default was already taken in an older profile.
            foreach (var action in RobotActions(Folding).Select(def => def.Action))
            {
                if (!initial.ContainsKey(action) && FindConflictingAction(action, GetKey(action)) != null)
                    _bindings[action] = "ZXCVBNMLKJHGFRTYUIOASDWEQ".Select(c => c.ToString())
                        .First(key => FindConflictingAction(action, key) == null);
            }
        }
    }

    public static bool IsReservedFixedKey(string keyToken)
    {
        var norm = NormalizeKeyToken(keyToken);
        return string.IsNullOrEmpty(norm) || ReservedFixedKeys.Contains(norm);
    }

    public string GetKey(InputAction action) =>
        _bindings.TryGetValue(action, out var key) ? key : string.Empty;

    public bool IsMatch(InputAction action, string keyToken)
    {
        if (!_bindings.TryGetValue(action, out var bound)) return false;
        var norm = NormalizeKeyToken(keyToken);
        if (string.Equals(bound, norm, StringComparison.OrdinalIgnoreCase)) return true;
        if (string.Equals(bound, "LeftShift", StringComparison.OrdinalIgnoreCase) && string.Equals(norm, "RightShift", StringComparison.OrdinalIgnoreCase)) return true;
        if (string.Equals(bound, "LeftCtrl", StringComparison.OrdinalIgnoreCase) && string.Equals(norm, "RightCtrl", StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    private static bool IsFreeFlyVerticalAction(InputAction action) =>
        action is InputAction.MoveUp or InputAction.MoveDown;

    private static bool IsRobotOnlyAction(InputAction action) =>
        action is InputAction.RobotSpinCcw or InputAction.RobotSpinCw or InputAction.RobotJump
            or InputAction.RobotLegLow or InputAction.RobotLegMiddle or InputAction.RobotLegHigh
            or InputAction.RobotFold or InputAction.RobotUnfold;

    /// <summary>
    /// Free-fly vertical keys (Shift/Ctrl) and robot-control keys (Shift/Ctrl/E) switch automatically by context,
    /// so they are allowed to share physical keys without conflicting with each other.
    /// </summary>
    public static bool CanActionsConflict(InputAction a, InputAction b)
    {
        if (a == b) return false;
        if ((IsFreeFlyVerticalAction(a) && IsRobotOnlyAction(b)) || (IsRobotOnlyAction(a) && IsFreeFlyVerticalAction(b)))
            return false;
        return true;
    }

    public InputAction? FindConflictingAction(InputAction targetAction, string keyToken)
    {
        var normalized = NormalizeKeyToken(keyToken);
        foreach (var (action, bound) in _bindings)
        {
            if (!CanActionsConflict(targetAction, action))
                continue;
            if (IsTokenEqual(bound, normalized))
                return action;
        }

        return null;
    }

    private static bool IsTokenEqual(string bound, string normalized)
    {
        if (string.Equals(bound, normalized, StringComparison.OrdinalIgnoreCase)) return true;
        if (string.Equals(bound, "LeftShift", StringComparison.OrdinalIgnoreCase)
            && string.Equals(normalized, "RightShift", StringComparison.OrdinalIgnoreCase)) return true;
        if (string.Equals(bound, "LeftCtrl", StringComparison.OrdinalIgnoreCase)
            && string.Equals(normalized, "RightCtrl", StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    public InputAction? FindActionForKey(string keyToken)
    {
        var normalized = NormalizeKeyToken(keyToken);
        foreach (var (action, bound) in _bindings)
        {
            if (IsTokenEqual(bound, normalized))
                return action;
        }

        return null;
    }

    public static string GetActionLabel(InputAction action)
    {
        foreach (var def in DefinitionsFor(action is InputAction.RobotFold or InputAction.RobotUnfold))
        {
            if (def.Action == action)
                return def.Label;
        }

        return action.ToString();
    }

    public bool Rebind(InputAction action, string newKeyToken, out InputAction? swappedAction)
    {
        swappedAction = null;
        if (!_bindings.ContainsKey(action))
            return false;

        var normalized = NormalizeKeyToken(newKeyToken);
        if (IsReservedFixedKey(normalized))
            return false;

        var oldKey = GetKey(action);
        var existing = FindConflictingAction(action, normalized);
        if (existing is not null && existing != action)
        {
            _bindings[existing.Value] = oldKey;
            swappedAction = existing.Value;
        }

        _bindings[action] = normalized;
        return true;
    }

    public void ResetDefaults()
    {
        foreach (var def in DefinitionsFor(Folding))
        {
            _bindings[def.Action] = def.DefaultKey;
        }
    }

    public Dictionary<InputAction, string> ExportDictionary() => new(_bindings);

    public static string FormatKeyDisplay(string keyToken) => NormalizeKeyToken(keyToken) switch
    {
        "D0" => "0",
        "D1" => "1",
        "D2" => "2",
        "D3" => "3",
        "D4" => "4",
        "D5" => "5",
        "D6" => "6",
        "D7" => "7",
        "D8" => "8",
        "D9" => "9",
        "LeftShift" => "Shift",
        "RightShift" => "R-Shift",
        "LeftCtrl" => "Ctrl",
        "RightCtrl" => "R-Ctrl",
        "Escape" => "ESC",
        "Space" => "Space",
        var other => other
    };

    public static string NormalizeKeyToken(string keyToken)
    {
        var trimmed = (keyToken ?? string.Empty).Trim();
        return trimmed switch
        {
            "1" => "D1",
            "2" => "D2",
            "3" => "D3",
            "4" => "D4",
            "5" => "D5",
            "6" => "D6",
            "7" => "D7",
            "8" => "D8",
            "9" => "D9",
            "0" => "D0",
            "Esc" or "ESC" => "Escape",
            "Shift" => "LeftShift",
            "Ctrl" or "Control" => "LeftCtrl",
            _ => trimmed
        };
    }
}
