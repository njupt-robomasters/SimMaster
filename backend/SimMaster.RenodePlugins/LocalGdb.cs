using System;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Threading;
using Antmicro.Renode.Sockets;

namespace Antmicro.Renode.Utilities;

// Renode 1.17.1's integer-port overload binds every interface. Attach an
// already-bound local terminal to the supported machine overload instead.
internal sealed class LocalGdb : IDisposable
{
    private readonly BoardClock board;
    public int Port { get; }

    public LocalGdb(BoardClock board)
    {
        this.board = board;
        const BindingFlags flags = BindingFlags.NonPublic | BindingFlags.Instance;
        var type = typeof(SocketServerProvider);
        var serverField = type.GetField("server", flags) ?? throw new MissingFieldException(type.Name, "server");
        var threadField = type.GetField("listenerThread", flags) ?? throw new MissingFieldException(type.Name, "listenerThread");
        var listener = type.GetMethod("ListenerThreadBody", flags) ?? throw new MissingMethodException(type.Name, "ListenerThreadBody");
        var terminal = new SocketServerProvider(false, serverName: "GDB");
        var socket = SocketsManager.Instance.AcquireSocket(null, AddressFamily.InterNetwork, SocketType.Stream,
            ProtocolType.Tcp, new IPEndPoint(IPAddress.Loopback, 0), listeningBacklog: 1, nameAppendix: "GDB");
        try
        {
            serverField.SetValue(terminal, socket);
            Port = ((IPEndPoint)socket.LocalEndPoint).Port;
            board.Machine.StartGdbServer(terminal);
            var thread = new Thread(listener.CreateDelegate<ThreadStart>(terminal)) { IsBackground = true, Name = "Local GDB" };
            threadField.SetValue(terminal, thread);
            thread.Start();
        }
        catch
        {
            SocketsManager.Instance.TryDropSocket(socket);
            throw;
        }
    }

    public void Dispose()
    {
        if (board.Machine.GdbStubs.ContainsKey(Port)) board.Machine.StopGdbServer(Port);
    }
}
