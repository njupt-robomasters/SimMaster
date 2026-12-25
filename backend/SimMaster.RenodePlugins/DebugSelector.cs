using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Threading;
using SimMaster.Mcu;

namespace Antmicro.Renode.Utilities;

// The selector is private to the parent process. Swapping the active endpoint
// closes existing SWD and GDB streams before exposing the next board.
internal sealed class DebugSelector : IDisposable
{
    private readonly TcpListener control = new(IPAddress.Loopback, 0);
    private readonly List<BoardClock> boards;
    private volatile bool closed;
    private LiveMemServer active;
    private readonly object gate = new();
    public int Port => ((IPEndPoint)control.LocalEndpoint).Port;

    public DebugSelector(List<BoardClock> boards)
    {
        this.boards = boards;
        control.Start();
        new Thread(Serve) { IsBackground = true, Name = "Board selector" }.Start();
    }

    private void Serve()
    {
        while (!closed)
        {
            try
            {
                using var client = control.AcceptTcpClient();
                client.ReceiveTimeout = 2000;
                var stream = client.GetStream();
                using var writer = new BinaryWriter(stream);
                int index = stream.ReadByte();
                lock (gate)
                {
                    if (closed || index < 0) return;
                    // Reset a single target in place. The active SWD selection,
                    // discovery file and concurrent waveform clients stay valid.
                    var action = (BoardAction)(index & 0xe0);
                    if (action is BoardAction.Restart or BoardAction.Clear or BoardAction.Restore)
                    {
                        try
                        {
                            boards[index & 31].Reset(null, true, action: action);
                            writer.Write(1);
                        }
                        catch (Exception e)
                        {
                            writer.Write(-1);
                            writer.Write(e.Message);
                        }
                        continue;
                    }
                    active?.Dispose();
                    active = index >= boards.Count ? null : new LiveMemServer(boards[index]);
                    writer.Write(active?.Port ?? 0);
                }
            }
            catch (Exception e) when (e is SocketException or IOException or ObjectDisposedException)
            {
                if (!closed) Console.Error.WriteLine(e.Message);
            }
        }
    }

    public void Dispose()
    {
        lock (gate)
        {
            closed = true;
            control.Stop();
            active?.Dispose();
        }
    }
}
