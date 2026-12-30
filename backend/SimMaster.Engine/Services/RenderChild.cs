using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using SimMaster.Core;
using SimMaster.Core.Platform;

namespace SimMaster.Engine.Services;

/// <summary>Owns a process, its local bootstrap socket and both diagnostic pipes.</summary>
internal sealed class RenderChild
{
    private readonly Process _process;
    private readonly RollingLogger _logger;
    private readonly RollingLogBuffer _logs;
    private readonly Queue<string> _stderr = new(), _stdout = new();
    private readonly Task _output, _errors;
    private TcpClient? _client;
    internal Task Exit { get; }
    internal NetworkStream Stream => _client!.GetStream();
    internal string Output => string.Join('\n', _stdout);
    private const string DevicePrefix = "SIMMASTER_GRAPHICS ";

    private RenderChild(ProcessStartInfo start, RollingLogger logger, RollingLogBuffer logs)
    {
        _logger = logger;
        _logs = logs;
        _process = ChildProcessGuard.Start(start);
        _output = ChildProcessGuard.DrainLinesAsync(_process.StandardOutput, line => Capture(_stdout, "stdout", line));
        _errors = ChildProcessGuard.DrainLinesAsync(_process.StandardError, line => Capture(_stderr, "stderr", line));
        Exit = _process.WaitForExitAsync();
    }

    private void Capture(Queue<string> tail, string name, string line)
    {
        if (string.IsNullOrWhiteSpace(line)) return;
        if (line.StartsWith(DevicePrefix, StringComparison.Ordinal))
        {
            // Process metadata only. Never inspect the per-frame render channel.
            try
            {
                using var doc = JsonDocument.Parse(line[DevicePrefix.Length..]);
                if (doc.RootElement.ValueKind == JsonValueKind.Object &&
                    doc.RootElement.TryGetProperty("gpu", out var gpu) && gpu.ValueKind == JsonValueKind.String &&
                    doc.RootElement.TryGetProperty("driver", out var driver) && driver.ValueKind == JsonValueKind.String)
                {
                    _logger.SetGraphicsInfo(gpu.GetString() ?? "unknown", driver.GetString() ?? "unknown");
                    return;
                }
            }
            catch (JsonException) { /* Preserve malformed driver output below. */ }
        }
        if (line.Length > 16384) line = line[^16384..];
        _logs.Append($"[{name}] {line}");
        if (tail.Count == 32) tail.Dequeue();
        tail.Enqueue(line);
    }

    internal static ProcessStartInfo Command(string executable)
    {
        var info = new ProcessStartInfo(executable)
        {
            WorkingDirectory = Path.GetDirectoryName(executable)!,
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
            RedirectStandardError = true, RedirectStandardOutput = true,
            StandardErrorEncoding = Encoding.UTF8, StandardOutputEncoding = Encoding.UTF8,
        };
        info.ArgumentList.Add("--headless");
        info.ArgumentList.Add("--no-activate");
        info.ArgumentList.Add("--mute-audio");
        return info;
    }

    internal static async Task<string> ListAdaptersAsync(string executable, RollingLogger logger, RollingLogBuffer logs,
        CancellationToken ct)
    {
        var info = Command(executable);
        info.ArgumentList.Add("--list-adapters");
        var child = new RenderChild(info, logger, logs);
        string? error;
        try
        {
            await child.Exit.WaitAsync(TimeSpan.FromSeconds(6), ct).ConfigureAwait(false);
        }
        finally
        {
            error = await child.CloseAsync().ConfigureAwait(false);
        }
        if (error is not null) throw new InvalidOperationException(error);
        return child.Output;
    }

    internal static async Task<RenderChild> LaunchAsync(ProcessStartInfo info, RollingLogger logger,
        RollingLogBuffer logs, CancellationToken ct)
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start(4);
        var nonce = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
        info.Environment["SIMMASTER_RENDER_NONCE"] = nonce;
        info.ArgumentList.Add("--host-port");
        info.ArgumentList.Add(((IPEndPoint)listener.LocalEndpoint).Port.ToString());
        logger.Info("RENDER", $"Launching {info.FileName}");
        var child = new RenderChild(info, logger, logs);
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromSeconds(12));
            var handshake = AuthenticateAsync(listener, Encoding.ASCII.GetBytes(nonce), timeout.Token);
            if (await Task.WhenAny(child.Exit, handshake).ConfigureAwait(false) == child.Exit)
                await timeout.CancelAsync().ConfigureAwait(false);
            child._client = await handshake.ConfigureAwait(false);
            if (child.Exit.IsCompleted) throw new IOException("render exited during startup");
            return child;
        }
        catch (Exception ex)
        {
            var diagnostic = await child.CloseAsync().ConfigureAwait(false);
            ct.ThrowIfCancellationRequested();
            var reason = ex is OperationCanceledException ? "render did not establish its local channel" : ex.Message;
            throw new InvalidOperationException(diagnostic ?? reason, ex);
        }
    }

    private static async Task<TcpClient> AuthenticateAsync(TcpListener listener, byte[] nonce, CancellationToken ct)
    {
        var received = new byte[nonce.Length];
        while (true)
        {
            var peer = await listener.AcceptTcpClientAsync(ct).ConfigureAwait(false);
            bool accepted = false;
            try
            {
                using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
                deadline.CancelAfter(TimeSpan.FromSeconds(1));
                await peer.GetStream().ReadExactlyAsync(received, deadline.Token).ConfigureAwait(false);
                if (CryptographicOperations.FixedTimeEquals(received, nonce))
                {
                    peer.NoDelay = true;
                    accepted = true;
                    return peer;
                }
            }
            catch (Exception e) when (e is IOException or SocketException ||
                                       e is OperationCanceledException && !ct.IsCancellationRequested)
            {
                // A spurious loopback connection cannot take ownership of the launch.
            }
            finally
            {
                if (!accepted) peer.Dispose();
            }
        }
    }

    internal async Task<string?> CloseAsync()
    {
        using var process = _process;
        _client?.Dispose();
        try { process.StandardInput.Close(); }
        catch (IOException) { /* Already gone. */ }
        var forced = false;
        try
        {
            await Exit.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false);
        }
        catch (TimeoutException)
        {
            forced = true;
            try { process.Kill(entireProcessTree: true); }
            catch (InvalidOperationException) when (process.HasExited) { forced = false; }
            await Exit.ConfigureAwait(false);
        }
        await Task.WhenAll(_output, _errors).ConfigureAwait(false);
        if (!forced && process.ExitCode == 0) return null;
        var error = Failure(process.ExitCode, _stderr, _stdout);
        _logger.Error("RENDER", error);
        return error;
    }

    internal static string Failure(int code, IEnumerable<string> stderr, IEnumerable<string> stdout)
    {
        var lines = stderr.Select(line => $"[stderr] {line}").Concat(stdout.Select(line => $"[stdout] {line}"));
        var detail = string.Join('\n', lines);
        return $"{FailureKind(detail)} (exitCode={code})\n{detail}".TrimEnd();
    }

    private static string FailureKind(string raw)
    {
        bool Has(string text) => raw.Contains(text, StringComparison.OrdinalIgnoreCase);
        if (Has("libvulkan.so") || Has("Vulkan ICD") || Has("No hardware Vulkan driver") ||
            Has("未检测到可用硬件 Vulkan 驱动")) return "未检测到可用硬件 Vulkan 驱动";
        if (Has("光追渲染器不可用") || Has("No hardware graphics adapter") || Has("No Metal device")) return "光追渲染器不可用";
        if (Has("正在切换渲染器")) return "正在切换渲染器";
        if (Has("场地资源未就绪") || Has("Arena asset not found")) return "场地资源未就绪";
        if (Has("Invalid render dimensions")) return "渲染尺寸无效";
        if (Has("render did not establish its local channel")) return "渲染连接超时";
        return "光追渲染器已退出";
    }

    // Only the local diagnostics UI may see raw driver output. For a remote peer,
    // rebuild the message from a closed vocabulary and an optional numeric exit code.
    internal static string PublicError(string raw)
    {
        var title = FailureKind(raw);
        const string key = "(exitCode=";
        var line = raw.AsSpan();
        var newline = line.IndexOfAny('\r', '\n');
        if (newline >= 0) line = line[..newline];
        var marker = line.IndexOf(key, StringComparison.Ordinal);
        if (marker < 0 || line[^1] != ')') return title;
        var code = line[(marker + key.Length)..^1];
        return int.TryParse(code, System.Globalization.NumberStyles.AllowLeadingSign,
            System.Globalization.CultureInfo.InvariantCulture, out var number)
            ? $"{title} (exitCode={number})" : title;
    }
}
