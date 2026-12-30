namespace SimMaster.Engine;

/// <summary>
/// Parsed command-line options for the headless SimMaster.Engine host.
/// </summary>
public sealed record EngineCliOptions
{
    public const int DefaultPort = 18740;
    public static readonly int[] FallbackPorts = [18740, 18741, 18742, 18743, 18744];

    internal Func<System.Net.IPAddress, bool> PairedPeer { get; init; } = _ => false;
    public bool AllowLan { get; init; }
    public bool KeepAlive { get; init; }
    public string[] AllowedOrigins { get; init; } = [];
    public string? SessionToken { get; init; }
    public bool Embedded => SessionToken is not null;
    public int? Port { get; init; }
    public string? AssetsDir { get; init; }
    public string? RenodeDir { get; init; }
    public string? QemuDir { get; init; }
    public string? RenderPath { get; init; }
    public string? ConfigDir { get; init; }
    public string? LogDir { get; init; }
    public string? CacheDir { get; init; }
    public bool LoopbackOnly { get; init; }
    public bool ExitOnStdinEof { get; init; }
    public bool ShowHelp { get; init; }
    public bool ShowVersion { get; init; }

    public bool UseFallbackPortRange => !Port.HasValue;

    public static EngineCliOptions Parse(string[] args)
    {
        int? port = null;
        string? token = null;
        bool allowLan = false, keepAlive = false;
        var origins = new List<string>();
        string? assetsDir = null;
        string? renodeDir = null;
        string? qemuDir = null;
        string? renderPath = null;
        string? configDir = null;
        string? logDir = null;
        string? cacheDir = null;
        bool loopbackOnly = false;
        bool exitOnStdinEof = false;
        bool showHelp = false;
        bool showVersion = false;

        for (int i = 0; i < args.Length; i++)
        {
            var arg = args[i];
            switch (arg)
            {
                case "--help":
                case "-h":
                    showHelp = true;
                    break;
                case "--version":
                case "-v":
                    showVersion = true;
                    break;
                case "--session-token":
                    if (!TryReadNext(args, ref i, out token) || token.Length != 64 || !token.All(Uri.IsHexDigit))
                        throw new ArgumentException("Expected a 32-byte hex session token.");
                    break;
                case "--allow-lan": allowLan = true; break;
                case "--keep-alive": keepAlive = true; break;
                case "--allow-origin":
                    if (!TryReadNext(args, ref i, out var origin) || !Uri.TryCreate(origin, UriKind.Absolute, out var uri)
                        || uri.Scheme is not ("http" or "https") || uri.PathAndQuery != "/" || uri.UserInfo != "" || uri.Fragment != "")
                        throw new ArgumentException("Expected a trusted HTTP(S) origin.");
                    origins.Add(uri.GetLeftPart(UriPartial.Authority));
                    break;
                case "--loopback-only":
                    loopbackOnly = true;
                    break;
                case "--exit-on-stdin-eof":
                    exitOnStdinEof = true;
                    break;
                case "--port":
                    if (TryReadNext(args, ref i, out var portText) && int.TryParse(portText, out var parsedPort)
                        && parsedPort is >= 0 and <= 65535)
                    {
                        port = parsedPort;
                    }
                    break;
                case "--assets-dir":
                    if (TryReadNext(args, ref i, out var a)) assetsDir = Path.GetFullPath(a);
                    break;
                case "--renode-dir":
                    if (TryReadNext(args, ref i, out var r)) renodeDir = Path.GetFullPath(r);
                    break;
                case "--qemu-dir":
                    if (TryReadNext(args, ref i, out var q)) qemuDir = Path.GetFullPath(q);
                    break;
                case "--render-path":
                    if (TryReadNext(args, ref i, out var s)) renderPath = Path.GetFullPath(s);
                    break;
                case "--config-dir":
                    if (TryReadNext(args, ref i, out var c)) configDir = Path.GetFullPath(c);
                    break;
                case "--log-dir":
                    if (TryReadNext(args, ref i, out var l)) logDir = Path.GetFullPath(l);
                    break;
                case "--cache-dir":
                    if (TryReadNext(args, ref i, out var cd)) cacheDir = Path.GetFullPath(cd);
                    break;
                default:
                    if (arg.StartsWith("--port=", StringComparison.Ordinal)
                        && int.TryParse(arg["--port=".Length..], out var eqPort)
                        && eqPort is >= 0 and <= 65535)
                    {
                        port = eqPort;
                    }
                    else if (arg.StartsWith("--assets-dir=", StringComparison.Ordinal))
                        assetsDir = Path.GetFullPath(arg["--assets-dir=".Length..]);
                    else if (arg.StartsWith("--renode-dir=", StringComparison.Ordinal))
                        renodeDir = Path.GetFullPath(arg["--renode-dir=".Length..]);
                    else if (arg.StartsWith("--qemu-dir=", StringComparison.Ordinal))
                        qemuDir = Path.GetFullPath(arg["--qemu-dir=".Length..]);
                    else if (arg.StartsWith("--render-path=", StringComparison.Ordinal))
                        renderPath = Path.GetFullPath(arg["--render-path=".Length..]);
                    else if (arg.StartsWith("--config-dir=", StringComparison.Ordinal))
                        configDir = Path.GetFullPath(arg["--config-dir=".Length..]);
                    else if (arg.StartsWith("--log-dir=", StringComparison.Ordinal))
                        logDir = Path.GetFullPath(arg["--log-dir=".Length..]);
                    else if (arg.StartsWith("--cache-dir=", StringComparison.Ordinal))
                        cacheDir = Path.GetFullPath(arg["--cache-dir=".Length..]);
                    break;
            }
        }

        if (allowLan && (token is not null || loopbackOnly))
            throw new ArgumentException("LAN access is only available in standalone mode.");
        if (token is not null) port = 0;
        return new EngineCliOptions
        {
            Port = port,
            SessionToken = token,
            AllowLan = allowLan,
            KeepAlive = keepAlive || token is not null,
            AllowedOrigins = origins.ToArray(),
            AssetsDir = assetsDir,
            RenodeDir = renodeDir,
            QemuDir = qemuDir,
            RenderPath = renderPath,
            ConfigDir = configDir,
            LogDir = logDir,
            CacheDir = cacheDir,
            LoopbackOnly = loopbackOnly,
            ExitOnStdinEof = exitOnStdinEof,
            ShowHelp = showHelp,
            ShowVersion = showVersion
        };
    }

    private static bool TryReadNext(string[] args, ref int index, out string value)
    {
        if (index + 1 < args.Length && !string.IsNullOrWhiteSpace(args[index + 1]))
        {
            value = args[++index];
            return true;
        }
        value = string.Empty;
        return false;
    }

    public static string HelpText =>
        """
        SimMaster.Engine - Headless local simulation, MCU, and sensor service host
          --allow-origin URL    Trust an additional web origin (repeatable)
          --allow-lan           Enable paired LAN access (standalone only)
          --keep-alive          Disable idle exit

        Usage:
          SimMaster.Engine [options]

        Options:
          --port <port>             Loopback HTTP/WebSocket port (default: 18740, fallback 18740..18744; 0 for ephemeral)
          --assets-dir <path>       Path to shared simulation assets directory
          --renode-dir <path>       Path to portable Renode runtime directory
          --qemu-dir <path>         Directory containing the SimMaster qemu-system-arm build
          --render-path <path>      Path to native render executable
          --config-dir <path>       Directory for persisted configuration and runtime state
          --log-dir <path>          Directory for rolling engine and subsystem log files
          --cache-dir <path>        Directory for derived shader and physics binary caches
          --loopback-only           Restrict sensor routing and renderer helpers to loopback interfaces
          --exit-on-stdin-eof       Exit cleanly when redirected stdin closes (used by desktop shell)
          --version, -v             Print engine version and exit
          --help, -h                Show this help message and exit
        """;
}
