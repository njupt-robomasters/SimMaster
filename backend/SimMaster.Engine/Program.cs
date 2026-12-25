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

using var cts = new CancellationTokenSource();
Console.CancelKeyPress += (_, e) =>
{
    e.Cancel = true;
    cts.Cancel();
};
AppDomain.CurrentDomain.ProcessExit += (_, _) => cts.Cancel();

await using var server = new EngineServer(options);
try
{
    await server.StartAsync(cts.Token);
    Console.WriteLine($"SimMaster.Engine v{EngineProtocolConstants.EngineVersion} listening on {server.BaseHttpUrl} (WS: {server.WebSocketUrl}, PID: {Environment.ProcessId})");
    await server.WaitForShutdownAsync(cts.Token);
    return 0;
}
catch (Exception ex)
{
    Console.Error.WriteLine($"[SimMaster.Engine] Fatal startup error: {ex.Message}");
    return 1;
}
