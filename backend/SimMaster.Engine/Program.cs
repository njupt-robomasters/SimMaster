using SimMaster.Core.Platform;
using SimMaster.Engine;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Server;

var options = EngineCliOptions.Parse(args);

if (options.ShowHelp)
{
    Console.WriteLine(EngineCliOptions.HelpText);
    return 0;
}

if (options.ShowVersion)
{
    Console.WriteLine(EngineProtocolConstants.EngineVersion);
    return 0;
}

// FileShare.None is a process-owned lock. A stale file after a crash does not prevent restart.
using var instance = OpenInstance(options);
if (!options.Embedded && instance == null)
{
    Console.Error.WriteLine("SimMaster Engine is already running in this directory.");
    return 1;
}

static FileStream? OpenInstance(EngineCliOptions options)
{
    if (options.Embedded) return null;
    var dir = options.ConfigDir ?? EnginePackage.DefaultConfigDir(AppContext.BaseDirectory);
    Directory.CreateDirectory(dir);
    try { return new FileStream(Path.Combine(dir, ".engine.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
    catch (IOException) { return null; }
}

using var cts = new CancellationTokenSource();
void RequestShutdown()
{
    try { cts.Cancel(); }
    catch (ObjectDisposedException) { }
}
Console.CancelKeyPress += (_, e) =>
{
    e.Cancel = true;
    RequestShutdown();
};
AppDomain.CurrentDomain.ProcessExit += (_, _) => RequestShutdown();

if (options.ExitOnStdinEof && Console.IsInputRedirected)
{
    _ = Task.Run(async () =>
    {
        try
        {
            using var stdin = Console.OpenStandardInput();
            var buf = new byte[64];
            while (!cts.IsCancellationRequested)
            {
                int read = await stdin.ReadAsync(buf, cts.Token).ConfigureAwait(false);
                if (read <= 0)
                {
                    RequestShutdown();
                    break;
                }
            }
        }
        catch (OperationCanceledException) { }
        catch
        {
            RequestShutdown();
        }
    });
}

await using var server = new EngineServer(options);
try
{
    await server.StartAsync(cts.Token);
    Console.WriteLine($"SimMaster.Engine v{EngineProtocolConstants.EngineVersion} listening on {server.BaseHttpUrl} (WS: {server.WebSocketUrl}, PID: {Environment.ProcessId})");
    Console.Out.Flush();
    await server.WaitForShutdownAsync(cts.Token);
    return 0;
}
catch (OperationCanceledException) when (cts.IsCancellationRequested)
{
    return 0;
}
catch (Exception ex)
{
    Console.Error.WriteLine($"[SimMaster.Engine] Fatal startup error: {ex.Message}");
    return 1;
}
