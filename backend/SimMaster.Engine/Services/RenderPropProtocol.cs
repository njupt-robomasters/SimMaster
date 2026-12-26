using System.Text.Json;
using System.Text.Json.Nodes;

namespace SimMaster.Engine.Services;

/// <summary>Converts one complete RenderPropState into a hosted renderer snapshot.</summary>
internal static class RenderPropProtocol
{
    internal static JsonObject BuildPropsSetStateJson(JsonElement props)
    {
        var result = new JsonObject
        {
            ["authoritative"] = true,
            ["runeAngle"] = Number(props, "powerRuneAngleRad"),
            ["runeDirection"] = Integer(props, "powerRuneDirection", -1, 1),
            ["runeLarge"] = Flag(props, "powerRuneLargeMode"),
        };
        WriteSide(props, result, "red", "stationDoorOpenRed");
        WriteSide(props, result, "blue", "stationDoorOpenBlue");
        return result;
    }

    private static void WriteSide(JsonElement props, JsonObject result, string side, string door)
    {
        result[side + "BaseHp"] = Integer(props, side + "BaseHp", 0, 10000, 10000);
        result[side + "BaseOpening"] = Math.Clamp(Number(props, side + "BaseOpening"), 0, 1);
        result[side + "BaseOffsetMm"] = Math.Clamp(Number(props, side + "BaseCrownOffsetMm"), -280, 280);
        result[side + "StationDoor"] = Math.Clamp(Number(props, door), 0, 1);

        string post = side + "Outpost";
        double speed = Math.Clamp(Number(props, post + "AngularSpeedRadS"), -5, 5);
        bool spinning = Flag(props, post + "Spinning", speed != 0);
        result[post + "Hp"] = Integer(props, post + "Hp", 0, 1000, 1000);
        result[post + "Angle"] = Number(props, post + "AngleRad");
        result[post + "Color"] = Text(props, post + "Owner", side) == "blue" ? 1 : 0;
        // Native Outpost::setSpin uses 1 = negative, 2 = positive. A braking rotor
        // can still have residual angular velocity after the drive stops.
        result[post + "Spin"] = !spinning ? 0 : speed < 0 ? 1 : 2;
        result[post + "AngularSpeed"] = speed;

        WriteRune(props, result, side);
        WriteCore(props, result, side + "Core");
    }

    private static void WriteRune(JsonElement props, JsonObject result, string side)
    {
        string key = side + "PowerRune";
        string output = side + "Rune";
        bool perTeam = props.TryGetProperty(key + "Stage", out _) || props.TryGetProperty(key + "LitMask", out _)
            || props.TryGetProperty(key + "LockedMask", out _);
        bool enabled = perTeam || Text(props, "powerRuneTeam", "none") == side;
        if (!perTeam) key = "powerRune";
        int lit = enabled ? Integer(props, key + "LitMask", 0, 31) : 0;
        int locked = enabled ? Integer(props, key + "LockedMask", 0, 31) : 0;
        int stage = Integer(props, key + "Stage", 0, 2);
        if (locked == 31) stage = 2;
        else if (stage == 0 && (lit | locked) != 0) stage = 1;
        result[output + "Stage"] = enabled ? stage : 0;
        result[output + "Mask"] = lit;
        result[output + "Completed"] = locked;
        result[output + "Groups"] = enabled ? Integer(props, key + "Progress", 0, 5, Integer(props, "powerRuneProgress", 0, 5)) : 0;
        result[output + "Large"] = enabled && Flag(props, key + "LargeMode", Flag(props, "powerRuneLargeMode"));
    }

    private static void WriteCore(JsonElement props, JsonObject result, string key)
    {
        props.TryGetProperty(key + "Joints", out var joints);
        result[key + "Stage"] = Integer(props, key + "Stage", 0, 8);
        result[key + "Level"] = Integer(props, key + "Level", 0, 4);
        result[key + "Target"] = Integer(props, key + "TargetDeg", -90, 90, 45);
        result[key + "JointDegrees"] = new JsonArray(
            Number(props, key + "TurnDeg"), Number(joints, "shoulder"), Number(joints, "elbow"),
            Number(joints, "wrist"), Number(joints, "yaw"), Number(joints, "spin"));
        result[key + "Tracks"] = new JsonArray(Number(joints, "lift"), Number(joints, "pitch"), Number(joints, "roll"));
        if (props.TryGetProperty(key + "Pose", out var pose) && pose.ValueKind == JsonValueKind.Array && pose.GetArrayLength() == 6)
            result[key + "Pose"] = JsonArray.Create(pose);
        if (props.TryGetProperty(key + "Color", out var colors) && colors.ValueKind == JsonValueKind.Array && colors.GetArrayLength() == 3)
            result[key + "Color"] = JsonArray.Create(colors);
    }

    private static double Number(JsonElement parent, string key, double fallback = 0) =>
        parent.ValueKind == JsonValueKind.Object && parent.TryGetProperty(key, out var value) &&
        value.ValueKind == JsonValueKind.Number && value.TryGetDouble(out double n) && double.IsFinite(n) ? n : fallback;

    private static int Integer(JsonElement parent, string key, int min, int max, int fallback = 0) =>
        (int)Math.Clamp(Math.Round(Number(parent, key, fallback)), min, max);

    private static bool Flag(JsonElement parent, string key, bool fallback = false) =>
        parent.TryGetProperty(key, out var value) && value.ValueKind is JsonValueKind.True or JsonValueKind.False
            ? value.GetBoolean() : fallback;

    private static string Text(JsonElement parent, string key, string fallback) =>
        parent.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString() ?? fallback : fallback;
}
