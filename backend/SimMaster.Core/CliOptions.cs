using System.Globalization;

namespace SimMaster.Core;

public sealed record CliOptions(
    AppPage InitialPage,
    bool Headless,
    bool SkipIntro,
    bool Mute,
    bool Windowed,
    int WindowWidth,
    int WindowHeight,
    LogLevel? LogLevelOverride,
    bool AutoHost,
    string? AutoJoinEndpoint,
    CliRoleKind Role,
    int? ControlPort,
    string? ConfigDir = null,
    string? LogDir = null,
    bool NoActivate = false,
    string? CacheDir = null,
    bool LoopbackOnly = false,
    int? HostPort = null,
    bool AllowSoftwareAdapter = false)
{
    public static CliOptions Default => new(
        InitialPage: AppPage.Splash,
        Headless: false,
        SkipIntro: false,
        Mute: false,
        Windowed: false,
        WindowWidth: 1280,
        WindowHeight: 720,
        LogLevelOverride: null,
        AutoHost: false,
        AutoJoinEndpoint: null,
        Role: CliRoleKind.Spectator,
        ControlPort: null,
        ConfigDir: null,
        LogDir: null,
        NoActivate: false,
        CacheDir: null,
        LoopbackOnly: false);

    public SeatRole ToDefaultSeatRole() => Role switch
    {
        CliRoleKind.Referee => SeatRole.Spectator,
        CliRoleKind.Spectator => SeatRole.Spectator,
        _ => SeatRole.RedPlayer
    };

    public RobotSlotId ToDefaultRobotSlot() => Role switch
    {
        CliRoleKind.Referee => RobotSlotId.Spectator,
        CliRoleKind.Spectator => RobotSlotId.Spectator,
        _ => RobotSlotId.Red3Infantry
    };

    public static CliOptions Parse(string[] args)
    {
        var page = AppPage.Splash;
        var pageExplicit = false;
        var headless = false;
        var skipIntro = false;
        var mute = false;
        var windowed = false;
        var width = 1280;
        var height = 720;
        LogLevel? logLevelOverride = null;
        var autoHost = false;
        string? autoJoin = null;
        var role = CliRoleKind.Spectator;
        int? controlPort = null;
        int? hostPort = null;
        string? configDir = null;
        string? logDir = null;
        string? cacheDir = null;
        var noActivate = false;
        var loopbackOnly = false;
        var allowSoftwareAdapter = false;

        for (var i = 0; i < args.Length; i++)
        {
            var token = args[i].Trim();
            if (string.IsNullOrEmpty(token)) continue;

            string? InlineValue(string arg)
            {
                var eq = arg.IndexOf('=');
                return eq > 0 && eq < arg.Length - 1 ? arg[(eq + 1)..] : null;
            }

            var key = token.Contains('=') ? token[..token.IndexOf('=')] : token;
            key = key.ToLowerInvariant();

            string? NextValue()
            {
                var inline = InlineValue(token);
                if (inline is not null) return inline;
                if (i + 1 < args.Length && !args[i + 1].StartsWith("--", StringComparison.Ordinal))
                    return args[++i];
                return null;
            }

            switch (key)
            {
                case "--headless":
                    headless = true;
                    windowed = true;
                    break;
                case "--page":
                    if (TryParsePage(NextValue(), out var parsedPage))
                    {
                        page = parsedPage;
                        pageExplicit = true;
                    }
                    break;
                case "--skip-intro":
                    skipIntro = true;
                    break;
                case "--allow-software-adapter":
                    allowSoftwareAdapter = true;
                    break;
                case "--mute":
                    mute = true;
                    break;
                case "--windowed":
                    windowed = true;
                    break;
                case "--no-activate":
                    noActivate = true;
                    windowed = true;
                    break;
                case "--size":
                    if (TryParseSize(NextValue(), out var w, out var h))
                    {
                        width = w;
                        height = h;
                    }
                    break;
                case "--log-level":
                    if (TryParseLogLevel(NextValue(), out var parsedLevel))
                        logLevelOverride = parsedLevel;
                    break;
                case "--host":
                    autoHost = true;
                    break;
                case "--host-port":
                    if (int.TryParse(NextValue(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var hp)
                        && hp is >= 0 and <= 65535)
                        hostPort = hp;
                    break;
                case "--join":
                    autoJoin = NextValue()?.Trim();
                    break;
                case "--role":
                    if (TryParseRole(NextValue(), out var parsedRole))
                        role = parsedRole;
                    break;
                case "--control-port":
                    if (int.TryParse(NextValue(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var cp)
                        && cp is >= 0 and <= 65535)
                        controlPort = cp;
                    break;
                case "--config-dir":
                    var cd = NextValue()?.Trim();
                    if (!string.IsNullOrWhiteSpace(cd)) configDir = cd;
                    break;
                case "--log-dir":
                    var ld = NextValue()?.Trim();
                    if (!string.IsNullOrWhiteSpace(ld)) logDir = ld;
                    break;
                case "--cache-dir":
                    var cacheArg = NextValue()?.Trim();
                    if (!string.IsNullOrWhiteSpace(cacheArg)) cacheDir = cacheArg;
                    break;
                case "--loopback-only":
                    loopbackOnly = true;
                    break;
            }
        }

        if (pageExplicit && page != AppPage.Splash)
            skipIntro = true;
        else if (skipIntro && page == AppPage.Splash)
            page = AppPage.Menu;

        if ((autoHost || !string.IsNullOrWhiteSpace(autoJoin)) && !pageExplicit && !skipIntro)
        {
            page = AppPage.Arena;
            skipIntro = true;
        }

        return new CliOptions(
            InitialPage: page,
            Headless: headless,
            SkipIntro: skipIntro,
            Mute: mute,
            Windowed: windowed,
            WindowWidth: width,
            WindowHeight: height,
            LogLevelOverride: logLevelOverride,
            AutoHost: autoHost,
            AutoJoinEndpoint: string.IsNullOrWhiteSpace(autoJoin) ? null : autoJoin,
            Role: role,
            ControlPort: controlPort,
            ConfigDir: configDir,
            LogDir: logDir,
            NoActivate: noActivate,
            CacheDir: cacheDir,
            LoopbackOnly: loopbackOnly,
            HostPort: hostPort,
            AllowSoftwareAdapter: allowSoftwareAdapter);
    }

    public static bool TryParsePage(string? value, out AppPage page)
    {
        page = AppPage.Splash;
        if (string.IsNullOrWhiteSpace(value)) return false;
        switch (value.Trim().ToLowerInvariant())
        {
            case "splash": page = AppPage.Splash; return true;
            case "menu": page = AppPage.Menu; return true;
            case "create":
            case "createroom":
            case "solo": page = AppPage.CreateRoom; return true;
            case "join":
            case "joinmatch":
            case "lan":
            case "wan": page = AppPage.JoinMatch; return true;
            case "lobby":
            case "arena": page = AppPage.Arena; return true;
            case "settings": page = AppPage.Settings; return true;
            default: return false;
        }
    }

    public static bool TryParseLogLevel(string? value, out LogLevel level)
    {
        level = LogLevel.Info;
        if (string.IsNullOrWhiteSpace(value)) return false;
        switch (value.Trim().ToLowerInvariant())
        {
            case "trace":
            case "debug": level = LogLevel.Debug; return true;
            case "info": level = LogLevel.Info; return true;
            case "warn":
            case "warning": level = LogLevel.Warn; return true;
            case "error":
            case "fatal": level = LogLevel.Error; return true;
            default: return false;
        }
    }

    public static bool TryParseRole(string? value, out CliRoleKind role)
    {
        role = CliRoleKind.Player;
        if (string.IsNullOrWhiteSpace(value)) return false;
        switch (value.Trim().ToLowerInvariant())
        {
            case "player": role = CliRoleKind.Player; return true;
            case "referee": role = CliRoleKind.Referee; return true;
            case "spectator": role = CliRoleKind.Spectator; return true;
            default: return false;
        }
    }

    public static bool TryParseSize(string? value, out int width, out int height)
    {
        width = 1280;
        height = 720;
        if (string.IsNullOrWhiteSpace(value)) return false;
        var parts = value.Trim().ToLowerInvariant().Split('x', StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length != 2) return false;
        if (int.TryParse(parts[0], NumberStyles.Integer, CultureInfo.InvariantCulture, out var w)
            && int.TryParse(parts[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out var h)
            && w is >= 640 and <= 7680
            && h is >= 480 and <= 4320)
        {
            width = w;
            height = h;
            return true;
        }
        return false;
    }
}
