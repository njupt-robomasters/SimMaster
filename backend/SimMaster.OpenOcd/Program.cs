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
            var files = Arguments(args, "-f", "--file");
            var commands = Arguments(args, "-c", "--command");
            bool simulator = files.Any(f => Path.GetFileName(f).Equals("simmaster.cfg", StringComparison.OrdinalIgnoreCase));
            if (!simulator && files.Count > 0) return Forward(args);
            Console.Error.WriteLine(Banner);
            if (args.Contains("--version")) return 0;
            int port = Discover();
            if (commands.Contains("noinit"))
            {
                foreach (var command in commands) Describe(command, port);
                return 0;
            }
            if (port == 0) return Disconnected(port);
            using var board = new SwdClient(port);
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
            using var cancellation = new CancellationTokenSource();
            Console.CancelKeyPress += (_, e) => { e.Cancel = true; cancellation.Cancel(); };
            using var fallback = new TcpListener(IPAddress.Loopback, 0);
            using var debugger = new TcpListener(IPAddress.Loopback, shell.GdbPort ?? 0);
            if (shell.TclPort is int tcl)
            {
                fallback.Start();
                int actual = board.StartFastTcl(tcl, ((IPEndPoint)fallback.LocalEndpoint).Port);
                Console.Error.WriteLine($"Info : Listening on port {actual} for tcl connections");
                Serve(fallback, client => Tcl(shell, client), cancellation.Token);
            }
            if (shell.GdbPort.HasValue)
            {
                debugger.Start();
                int actual = ((IPEndPoint)debugger.LocalEndpoint).Port;
                Console.Error.WriteLine($"Info : starting gdb server for {board.Target} on {actual}");
                Console.Error.WriteLine($"Info : Listening on port {actual} for gdb connections");
                Serve(debugger, client => new GdbRelay(shell, board).Run(client), cancellation.Token);
            }
            if (shell.TclPort is null && shell.GdbPort is null) return 0;
            while (!cancellation.IsCancellationRequested && !shell.Shutdown && board.Connected) Thread.Sleep(100);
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

    private static List<string> Arguments(string[] args, string shortOption, string longOption)
    {
        var values = new List<string>();
        for (int i = 0; i + 1 < args.Length; i++)
            if (args[i] == shortOption || args[i] == longOption) values.Add(args[++i]);
        return values;
    }

    private static int Forward(string[] args)
    {
        string executable = Environment.GetEnvironmentVariable("SIMMASTER_REAL_OPENOCD") ?? "openocd";
        if (Path.GetFullPath(executable).Equals(Environment.ProcessPath, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Set SIMMASTER_REAL_OPENOCD to the external probe executable.");
        var start = new ProcessStartInfo(executable) { UseShellExecute = false };
        foreach (var arg in args) start.ArgumentList.Add(arg);
        using var child = ChildProcessGuard.Start(start);
        child.WaitForExit();
        return child.ExitCode;
    }

    private static int Discover()
    {
        string config = Environment.GetEnvironmentVariable("SIMMASTER_CONFIG_DIR")
            ?? Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "../.."));
        string file = Path.Combine(config, "user_data", "swd");
        string? value = Environment.GetEnvironmentVariable("SIMMASTER_MEM_PORT");
        if (value == null && File.Exists(file)) value = File.ReadAllText(file);
        return ushort.TryParse(value, out var port) ? port : 0;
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
