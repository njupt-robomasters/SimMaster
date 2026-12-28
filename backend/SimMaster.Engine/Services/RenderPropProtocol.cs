using System.Text.Json;

namespace SimMaster.Engine.Services;

/// <summary>One normalized, comparable snapshot of all five native arena devices.</summary>
internal static class RenderPropProtocol
{
    internal readonly record struct State(double Angle, int Direction, bool Large, Side Red, Side Blue);
    internal readonly record struct Side(
        int BaseHp, double Opening, double Offset, double Door,
        int OutpostHp, double Angle, int Color, int Spin, double Speed,
        int RuneStage, int Mask, int Completed, int Groups, bool Large,
        int CoreStage, int Level, int Target, Joints Degrees, Tracks Tracks, CorePose? Pose, CoreLights? Colors);
    internal readonly record struct Joints(double Turn, double Shoulder, double Elbow, double Wrist, double Yaw, double Spin);
    internal readonly record struct Tracks(double Lift, double Pitch, double Roll);
    internal readonly record struct CorePose(double X, double Y, double Z, double Yaw, double Pitch, double Roll);
    internal readonly record struct CoreLights(double Scale, double Strips, double Mark);

    // Resolve all input and RPC keys once. The same conversion feeds both
    // comparison and output, including a stopped rotor with residual speed.
    private sealed class Keys(string side, string door)
    {
        public readonly string Team = side, Door = door, StationDoor = side + "StationDoor";
        public readonly string BaseHp = side + "BaseHp", Opening = side + "BaseOpening",
            CrownOffset = side + "BaseCrownOffsetMm", BaseOffset = side + "BaseOffsetMm";
        public readonly string OutpostHp = side + "OutpostHp", AngleRad = side + "OutpostAngleRad",
            Angle = side + "OutpostAngle", Owner = side + "OutpostOwner", Color = side + "OutpostColor",
            Spinning = side + "OutpostSpinning", Spin = side + "OutpostSpin",
            SpeedRadS = side + "OutpostAngularSpeedRadS", Speed = side + "OutpostAngularSpeed";
        public readonly string Stage = side + "PowerRuneStage", Lit = side + "PowerRuneLitMask",
            Locked = side + "PowerRuneLockedMask", Progress = side + "PowerRuneProgress", Large = side + "PowerRuneLargeMode";
        public readonly string RuneStage = side + "RuneStage", Mask = side + "RuneMask",
            Completed = side + "RuneCompleted", Groups = side + "RuneGroups", RuneLarge = side + "RuneLarge";
        public readonly string CoreStage = side + "CoreStage", Level = side + "CoreLevel",
            TargetDeg = side + "CoreTargetDeg", Target = side + "CoreTarget", Turn = side + "CoreTurnDeg",
            Joints = side + "CoreJoints", JointDegrees = side + "CoreJointDegrees", Tracks = side + "CoreTracks",
            Pose = side + "CorePose", Colors = side + "CoreColor";
    }

    private static readonly Keys Red = new("red", "stationDoorOpenRed");
    private static readonly Keys Blue = new("blue", "stationDoorOpenBlue");

    internal static State Read(JsonElement props) => new(
        Number(props, "powerRuneAngleRad"), Integer(props, "powerRuneDirection", -1, 1),
        Flag(props, "powerRuneLargeMode"), ReadSide(props, Red), ReadSide(props, Blue));

    private static Side ReadSide(JsonElement props, Keys k)
    {
        double speed = Math.Clamp(Number(props, k.SpeedRadS), -5, 5);
        bool spinning = Flag(props, k.Spinning, speed != 0);
        bool blue = props.TryGetProperty(k.Owner, out var owner) && owner.ValueKind == JsonValueKind.String
            ? owner.ValueEquals("blue"u8) : k == Blue;

        bool perTeam = props.TryGetProperty(k.Stage, out _) || props.TryGetProperty(k.Lit, out _)
            || props.TryGetProperty(k.Locked, out _);
        bool enabled = perTeam || (props.TryGetProperty("powerRuneTeam", out var team)
            && team.ValueKind == JsonValueKind.String && team.ValueEquals(k.Team));
        int lit = enabled ? Integer(props, perTeam ? k.Lit : "powerRuneLitMask", 0, 31) : 0;
        int locked = enabled ? Integer(props, perTeam ? k.Locked : "powerRuneLockedMask", 0, 31) : 0;
        int stage = enabled ? Integer(props, perTeam ? k.Stage : "powerRuneStage", 0, 2) : 0;
        if (locked == 31) stage = 2;
        else if (stage == 0 && (lit | locked) != 0) stage = 1;
        int groups = Integer(props, "powerRuneProgress", 0, 5);
        bool large = Flag(props, "powerRuneLargeMode");
        if (perTeam)
        {
            groups = Integer(props, k.Progress, 0, 5, groups);
            large = Flag(props, k.Large, large);
        }

        props.TryGetProperty(k.Joints, out var j);
        return new Side(
            Integer(props, k.BaseHp, 0, 10000, 10000), Math.Clamp(Number(props, k.Opening), 0, 1),
            Math.Clamp(Number(props, k.CrownOffset), -280, 280), Math.Clamp(Number(props, k.Door), 0, 1),
            Integer(props, k.OutpostHp, 0, 1000, 1000), Number(props, k.AngleRad), blue ? 1 : 0,
            !spinning ? 0 : speed < 0 ? 1 : 2, speed,
            stage, lit, locked, enabled ? groups : 0, enabled && large,
            Integer(props, k.CoreStage, 0, 8), Integer(props, k.Level, 0, 4), Integer(props, k.TargetDeg, -90, 90, 45),
            new(Number(props, k.Turn), Number(j, "shoulder"), Number(j, "elbow"),
                Number(j, "wrist"), Number(j, "yaw"), Number(j, "spin")),
            new(Number(j, "lift"), Number(j, "pitch"), Number(j, "roll")),
            ArrayOf(props, k.Pose, 6, out var p)
                ? new CorePose(Value(p[0]), Value(p[1]), Value(p[2]), Value(p[3]), Value(p[4]), Value(p[5])) : null,
            ArrayOf(props, k.Colors, 3, out var c) ? new CoreLights(Value(c[0]), Value(c[1]), Value(c[2])) : null);
    }

    internal static void Write(Utf8JsonWriter writer, in State state)
    {
        writer.WriteStartObject();
        writer.WriteBoolean("authoritative"u8, true);
        writer.WriteNumber("runeAngle"u8, state.Angle);
        writer.WriteNumber("runeDirection"u8, state.Direction);
        writer.WriteBoolean("runeLarge"u8, state.Large);
        WriteSide(writer, Red, state.Red);
        WriteSide(writer, Blue, state.Blue);
        writer.WriteEndObject();
    }

    private static void WriteSide(Utf8JsonWriter w, Keys k, in Side side)
    {
        w.WriteNumber(k.BaseHp, side.BaseHp);
        w.WriteNumber(k.Opening, side.Opening);
        w.WriteNumber(k.BaseOffset, side.Offset);
        w.WriteNumber(k.StationDoor, side.Door);
        w.WriteNumber(k.OutpostHp, side.OutpostHp);
        w.WriteNumber(k.Angle, side.Angle);
        w.WriteNumber(k.Color, side.Color);
        w.WriteNumber(k.Spin, side.Spin);
        w.WriteNumber(k.Speed, side.Speed);
        w.WriteNumber(k.RuneStage, side.RuneStage);
        w.WriteNumber(k.Mask, side.Mask);
        w.WriteNumber(k.Completed, side.Completed);
        w.WriteNumber(k.Groups, side.Groups);
        w.WriteBoolean(k.RuneLarge, side.Large);
        w.WriteNumber(k.CoreStage, side.CoreStage);
        w.WriteNumber(k.Level, side.Level);
        w.WriteNumber(k.Target, side.Target);
        var j = side.Degrees;
        WriteValues(w, k.JointDegrees, [j.Turn, j.Shoulder, j.Elbow, j.Wrist, j.Yaw, j.Spin]);
        WriteValues(w, k.Tracks, [side.Tracks.Lift, side.Tracks.Pitch, side.Tracks.Roll]);
        if (side.Pose is { } p) WriteValues(w, k.Pose, [p.X, p.Y, p.Z, p.Yaw, p.Pitch, p.Roll]);
        if (side.Colors is { } c) WriteValues(w, k.Colors, [c.Scale, c.Strips, c.Mark]);
    }

    private static void WriteValues(Utf8JsonWriter w, string key, ReadOnlySpan<double> values)
    {
        w.WriteStartArray(key);
        foreach (var value in values) w.WriteNumberValue(value);
        w.WriteEndArray();
    }

    private static bool ArrayOf(JsonElement parent, string key, int length, out JsonElement array) =>
        parent.TryGetProperty(key, out array) && array.ValueKind == JsonValueKind.Array && array.GetArrayLength() == length;

    private static double Value(JsonElement value, double fallback = 0) =>
        value.ValueKind == JsonValueKind.Number && value.TryGetDouble(out double n) && double.IsFinite(n) ? n : fallback;

    private static double Number(JsonElement parent, string key, double fallback = 0) =>
        parent.ValueKind == JsonValueKind.Object && parent.TryGetProperty(key, out var value) ? Value(value, fallback) : fallback;

    private static int Integer(JsonElement parent, string key, int min, int max, int fallback = 0) =>
        (int)Math.Clamp(Math.Round(Number(parent, key, fallback)), min, max);

    private static bool Flag(JsonElement parent, string key, bool fallback = false) =>
        parent.TryGetProperty(key, out var value) && value.ValueKind is JsonValueKind.True or JsonValueKind.False
            ? value.GetBoolean() : fallback;
}
