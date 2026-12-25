namespace SimMaster.Engine;

/// <summary>
/// Parsed command-line options for the headless SimMaster.Engine host.
/// </summary>
public sealed record EngineCliOptions
{
    public const int DefaultPort = 18740;
    public static readonly int[] FallbackPorts = [18740, 18741, 18742, 18743, 18744];

    public int? Port { get; init; }
    public string? AssetsDir { get; init; }
    public string? WebDistDir { get; init; }
    public string? RenodeDir { get; init; }
    public string? SimRenderPath { get; init; }
    public string? ConfigDir { get; init; }
    public string? LogDir { get; init; }
    public bool LoopbackOnly { get; init; }
    public bool ExitOnStdinEof { get; init; }
    public bool ShowHelp { get; init; }
    public bool ShowVersion { get; init; }

    public bool UseFallbackPortRange => !Port.HasValue;

    public static EngineCliOptions Parse(string[] args)
    {
        int? port = null;
        string? assetsDir = null;
        string? webDistDir = null;
        string? renodeDir = null;
        string? simRenderPath = null;
        string? configDir = null;
        string? logDir = null;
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
                case "--web-dist-dir":
                    if (TryReadNext(args, ref i, out var w)) webDistDir = Path.GetFullPath(w);
                    break;
                case "--renode-dir":
                    if (TryReadNext(args, ref i, out var r)) renodeDir = Path.GetFullPath(r);
                    break;
                case "--simrender-path":
                    if (TryReadNext(args, ref i, out var s)) simRenderPath = Path.GetFullPath(s);
                    break;
                case "--config-dir":
                    if (TryReadNext(args, ref i, out var c)) configDir = Path.GetFullPath(c);
                    break;
                case "--log-dir":
                    if (TryReadNext(args, ref i, out var l)) logDir = Path.GetFullPath(l);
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
                    else if (arg.StartsWith("--web-dist-dir=", StringComparison.Ordinal))
                        webDistDir = Path.GetFullPath(arg["--web-dist-dir=".Length..]);
                    else if (arg.StartsWith("--renode-dir=", StringComparison.Ordinal))
                        renodeDir = Path.GetFullPath(arg["--renode-dir=".Length..]);
                    else if (arg.StartsWith("--simrender-path=", StringComparison.Ordinal))
                        simRenderPath = Path.GetFullPath(arg["--simrender-path=".Length..]);
                    else if (arg.StartsWith("--config-dir=", StringComparison.Ordinal))
                        configDir = Path.GetFullPath(arg["--config-dir=".Length..]);
                    else if (arg.StartsWith("--log-dir=", StringComparison.Ordinal))
                        logDir = Path.GetFullPath(arg["--log-dir=".Length..]);
                    break;
            }
        }

        return new EngineCliOptions
        {
            Port = port,
            AssetsDir = assetsDir,
            WebDistDir = webDistDir,
            RenodeDir = renodeDir,
            SimRenderPath = simRenderPath,
            ConfigDir = configDir,
            LogDir = logDir,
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
        SimMaster.Engine - Headless local simulation, MCU, sensor, and LAN service host

        Usage:
          SimMaster.Engine [options]

        Options:
          --port <port>             Loopback HTTP/WebSocket port (default: 18740, fallback 18740..18744; 0 for ephemeral)
          --assets-dir <path>       Path to shared simulation assets directory
          --web-dist-dir <path>     Path to built web frontend directory served by the optional LAN Web Server
          --renode-dir <path>       Path to portable Renode runtime directory
          --simrender-path <path>   Path to native SimRender executable
          --config-dir <path>       Directory for persisted configuration and runtime state
          --log-dir <path>          Directory for rolling engine and subsystem log files
          --loopback-only           Restrict LAN discovery and sensor routing to loopback interfaces
          --exit-on-stdin-eof       Exit cleanly when redirected stdin closes (used by desktop shell)
          --version, -v             Print engine version and exit
          --help, -h                Show this help message and exit
        """;
}
