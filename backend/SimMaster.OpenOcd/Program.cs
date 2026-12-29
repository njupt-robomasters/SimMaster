using SimMaster.Core.Platform;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;

namespace SimMaster.OpenOcd;

internal static class Program
{
    private const string Banner = "Open On-Chip Debugger 0.12.0 (SimMaster)";

    private static int Main(string[] args)
    {
        try
        {
            var (files, commands) = ParseOptions(args);
            if (!files.Any(IsVirtualProbe))
            {
                // EmberProbe queries the adapter list before selecting a .cfg file.
                // Let a native installation report its actual drivers. A standalone
                // simulator can still answer discovery queries without OpenOCD.
                bool discovery = files.Count == 0 && (args is ["--version"] or ["-v"] ||
                    (commands.Contains("noinit") && commands.Contains("adapter list")));
                string? probe = FindHardwareProbe(Environment.GetEnvironmentVariable("SIMMASTER_REAL_OPENOCD"),
                    Environment.ProcessPath, Environment.GetEnvironmentVariable("PATH"));
                if (probe is not null) return Forward(probe, args);
                if (!discovery)
                    throw new FileNotFoundException("External OpenOCD not found. Set SIMMASTER_REAL_OPENOCD to the hardware probe executable.");
            }
            else if (files.Any(file => !IsVirtualProbe(file) && InDirectory(file, "interface")))
                throw new ArgumentException("Select one OpenOCD interface per invocation.");
            Console.Error.WriteLine(Banner);
            if (args.Contains("--version") || args.Contains("-v")) return 0;
            int port = Discover();
            if (commands.Contains("noinit"))
            {
                foreach (var command in commands) Describe(command, port);
                return 0;
            }
            if (port == 0) return Disconnected(port);
            using var board = new SwdClient(port);
            foreach (var file in files)
            {
                if (InDirectory(file, "target") &&
                    !string.Equals(Path.GetFileNameWithoutExtension(file), board.Profile.DebugTarget, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException($"Target {Path.GetFileName(file)} does not match the active SWD board {board.Profile.Chip}.");
            }
            string model = $"{board.Profile.Model}, chip={board.Profile.Chip}";
            Console.Error.WriteLine($"Info : SimMaster virtual SWD: board={model}, endpoint=127.0.0.1:{port}");
            string core = board.Profile.Core;
            Console.Error.WriteLine($"Info : [{board.Target}] Cortex-{core} r0p1 processor detected");
            Console.Error.WriteLine($"Info : [{board.Target}] target has 6 breakpoints, 4 watchpoints");
            var shell = new Commands(board);
            foreach (string command in commands)
            {
                var response = shell.Execute(command);
                if (response.Length != 0) Console.Error.WriteLine(response);
                if (shell.Shutdown) return 0;
            }
            if (shell.TclPort is null && shell.GdbPort is null) return 0;
            // Only a fully bound proxy for this exact SWD endpoint, chip and pair
            // of fixed ports can satisfy a second launch. A caller requesting an
            // ephemeral port always gets a separate server and lifetime.
            string? markerName = shell.GdbPort is > 0 && shell.TclPort is > 0
                ? $"SimMaster.OpenOcd.{port}.{board.Target}.{shell.GdbPort}.{shell.TclPort}" : null;
            if (markerName is not null && Mutex.TryOpenExisting(markerName, out var existing))
            {
                existing.Dispose();
                Console.Error.WriteLine($"Info : Reusing GDB 127.0.0.1:{shell.GdbPort} and Tcl 127.0.0.1:{shell.TclPort} for {board.Target}.");
                return 0;
            }
            using var cancellation = new CancellationTokenSource();
            Console.CancelKeyPress += (_, e) => { e.Cancel = true; cancellation.Cancel(); };
            using var fallback = new TcpListener(IPAddress.Loopback, 0);
            using var debugger = new TcpListener(IPAddress.Loopback, shell.GdbPort ?? 0);
            int? tclPort = null;
            if (shell.GdbPort.HasValue)
            {
                try { debugger.Start(); }
                catch (SocketException e)
                {
                    throw new IOException($"Cannot bind GDB on 127.0.0.1:{shell.GdbPort}: {e.Message}", e);
                }
            }
            if (shell.TclPort is int tcl)
            {
                fallback.Start();
                try { tclPort = board.StartFastTcl(tcl, ((IPEndPoint)fallback.LocalEndpoint).Port); }
                catch (InvalidOperationException e)
                {
                    throw new IOException($"Cannot bind Tcl on 127.0.0.1:{tcl}: {e.Message}", e);
                }
                Serve(fallback, client => Tcl(shell, client), cancellation.Token);
            }
            using var marker = markerName is null ? null : new Mutex(false, markerName);
            if (tclPort.HasValue) Console.Error.WriteLine($"Info : Listening on port {tclPort} for tcl connections");
            if (shell.GdbPort.HasValue)
            {
                int actual = ((IPEndPoint)debugger.LocalEndpoint).Port;
                Console.Error.WriteLine($"Info : starting gdb server for {board.Target} on {actual}");
                Console.Error.WriteLine($"Info : Listening on port {actual} for gdb connections");
                Serve(debugger, client => new GdbRelay(shell, board).Run(client), cancellation.Token);
            }
            while (!cancellation.IsCancellationRequested && !shell.Shutdown)
            {
                if (!board.Connected) return Disconnected(port);
                Thread.Sleep(100);
            }
            cancellation.Cancel();
            return 0;
        }
        catch (SocketException e) when (e.SocketErrorCode == SocketError.ConnectionRefused)
        { return Disconnected(Discover()); }
        catch (Exception e)
        {
            Console.Error.WriteLine("Error: " + e.Message);
            return 1;
        }
    }

    private static bool IsVirtualProbe(string file) =>
        Path.GetFileName(file).Equals("simmaster.cfg", StringComparison.OrdinalIgnoreCase);

    private static bool InDirectory(string file, string name) =>
        string.Equals(Path.GetFileName(Path.GetDirectoryName(file)), name, StringComparison.OrdinalIgnoreCase);

    private static (List<string> Files, List<string> Commands) ParseOptions(string[] args)
    {
        var files = new List<string>();
        var commands = new List<string>();
        for (int i = 0; i < args.Length; i++)
        {
            var arg = args[i];
            if (arg == "--") break;
            if (arg is "-f" or "--file" or "-c" or "--command" or "-s" or "--search" or "-l" or "--log_output")
            {
                if (++i == args.Length) throw new ArgumentException($"Missing argument for {arg}.");
                if (arg is "-f" or "--file") files.Add(args[i]);
                if (arg is "-c" or "--command") commands.Add(args[i]);
            }
            else if (arg.StartsWith("--file=", StringComparison.Ordinal)) files.Add(arg[7..]);
            else if (arg.StartsWith("--command=", StringComparison.Ordinal)) commands.Add(arg[10..]);
            else if (arg.StartsWith("-f", StringComparison.Ordinal)) files.Add(arg[2..]);
            else if (arg.StartsWith("-c", StringComparison.Ordinal)) commands.Add(arg[2..]);
        }
        return (files, commands);
    }

    private static int Forward(string probe, string[] args)
    {
        if (Environment.GetEnvironmentVariable("SIMMASTER_OPENOCD_FORWARDING") == "1")
            throw new InvalidOperationException("Set SIMMASTER_REAL_OPENOCD to the external probe executable.");
        var start = new ProcessStartInfo(probe) { UseShellExecute = false };
        start.Environment["SIMMASTER_OPENOCD_FORWARDING"] = "1";
        foreach (var arg in args) start.ArgumentList.Add(arg);
        using var child = ChildProcessGuard.Start(start);
        child.WaitForExit();
        return child.ExitCode;
    }

    private static string? FindHardwareProbe(string? configured, string? self, string? searchPath)
    {
        var comparer = OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal;
        string binary = string.IsNullOrWhiteSpace(configured) ? "openocd" : configured.Trim().Trim('"');
        if (OperatingSystem.IsWindows() && !binary.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) binary += ".exe";
        var candidates = Path.GetFileName(binary) == binary
            ? (searchPath ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries)
                .Select(dir => Path.Combine(dir.Trim('"'), binary))
            : new[] { binary };
        foreach (string candidate in candidates)
        {
            if (!File.Exists(candidate)) continue;
            var file = new FileInfo(candidate);
            string path = file.ResolveLinkTarget(true)?.FullName ?? file.FullName;
            if (comparer.Equals(path, self)) continue;
            if (!OperatingSystem.IsWindows() && (File.GetUnixFileMode(path) &
                (UnixFileMode.UserExecute | UnixFileMode.GroupExecute | UnixFileMode.OtherExecute)) == 0) continue;
            if (file.Directory?.Parent is { Name: "openocd_proxy" } proxy &&
                File.Exists(Path.Combine(proxy.FullName, "scripts", "interface", "simmaster.cfg"))) continue;
            return path;
        }
        return null;
    }

    private static int Discover()
    {
        if (Environment.GetEnvironmentVariable("SIMMASTER_MEM_PORT") is { } endpoint)
            return ushort.TryParse(endpoint, out var port) ? port : 0;
        if (Environment.GetEnvironmentVariable("SIMMASTER_CONFIG_DIR") is { Length: > 0 } config)
            return ReadEndpoint(config);

        // An IDE attached to a standalone package must never select a desktop
        // instance, even when that instance currently has SWD enabled.
        var engine = new DirectoryInfo(AppContext.BaseDirectory);
        if (EnginePackage.IsStandalone(engine.FullName)) return ReadEndpoint(engine.FullName);
        string appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        int desktopPort = ReadEndpoint(Path.Combine(appData, "SimMaster"));
        if (desktopPort != 0) return desktopPort;
        var root = engine.Parent is { Name: "runtime", Parent: { } resources } ? resources : engine;
        return ReadEndpoint(root.FullName);
    }

    private static int ReadEndpoint(string config)
    {
        string file = Path.Combine(EnginePackage.UserDataDir(config), "swd");
        try
        {
            return File.Exists(file) && ushort.TryParse(File.ReadAllText(file), out var port) ? port : 0;
        }
        catch (FileNotFoundException) { return 0; } // SWD was toggled off during discovery.
    }

    private static int Disconnected(int port)
    {
        Console.Error.WriteLine($"Error: Error connecting DP: cannot read IDR (127.0.0.1:{port})");
        Console.Error.WriteLine("Error: DP initialisation failed (TARGET_NOT_CONNECTED)");
        return 1;
    }

    // Probe preflight uses noinit and must also work before emulation starts.
    private static void Describe(string command, int port)
    {
        if (command == "adapter list") Console.Error.WriteLine("cmsis-dap");
        if (command.StartsWith("echo ", StringComparison.Ordinal))
            Console.Error.WriteLine(command[5..].Replace("[adapter name]", "cmsis-dap").Replace("[transport select]", "swd"));
        if (!command.StartsWith("puts EP_PROFILE_BEGIN", StringComparison.Ordinal)) return;
        Console.Error.WriteLine("EP_PROFILE_BEGIN");
        foreach (string line in new[] { "adapter driver cmsis-dap", "cmsis-dap backend tcp", "cmsis-dap tcp host 127.0.0.1",
                     $"cmsis-dap tcp port {port}", "transport select swd" })
        {
            if (port == 0 && line.StartsWith("cmsis-dap tcp port", StringComparison.Ordinal)) continue;
            Console.Error.WriteLine("EP_PROFILE_WORD=" + string.Join(':', line.Split(' ').Select(word =>
                string.Concat(word.Select(c => ((int)c).ToString("x6"))))));
        }
        Console.Error.WriteLine("EP_PROFILE_END");
    }

    private static void Serve(TcpListener listener, Action<TcpClient> handle, CancellationToken token)
    {
        _ = Task.Run(async () =>
        {
            while (!token.IsCancellationRequested)
            {
                TcpClient client;
                try { client = await listener.AcceptTcpClientAsync(token); }
                catch (Exception e) when (e is OperationCanceledException or ObjectDisposedException or SocketException) { return; }
                _ = Task.Run(() =>
                {
                    using (client)
                    {
                        client.NoDelay = true;
                        try { handle(client); }
                        catch (Exception e) { Console.Error.WriteLine("Error: " + e.Message); }
                    }
                });
            }
        });
    }

    private static void Tcl(Commands shell, TcpClient client)
    {
        var stream = client.GetStream();
        using var buffer = new MemoryStream();
        while (stream.ReadByte() is int value && value >= 0 && buffer.Length < 1024 * 1024)
        {
            if (value != 0x1a) { buffer.WriteByte((byte)value); continue; }
            string script = Encoding.UTF8.GetString(buffer.GetBuffer(), 0, (int)buffer.Length);
            buffer.SetLength(0);
            string result;
            try { result = shell.Execute(script); }
            catch (Exception e) { result = "EP_ERR:" + e.Message; }
            stream.Write(Encoding.UTF8.GetBytes(result + '\x1a'));
            if (shell.Shutdown) break;
        }
    }
}
