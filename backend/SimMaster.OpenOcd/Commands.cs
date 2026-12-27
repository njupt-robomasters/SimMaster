using System.Buffers.Binary;
using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using SimMaster.Mcu;

namespace SimMaster.OpenOcd;

// OpenOCD command subset for the virtual interface. Physical probes are passed
// directly to the external OpenOCD interpreter, including their board scripts.
internal sealed class Commands(SwdClient board)
{
    public int? GdbPort { get; private set; } = 3333;
    public int? TclPort { get; private set; } = 6666;
    public volatile bool Shutdown;
    private static readonly string[] RegisterNames = ["r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8", "r9", "r10", "r11", "r12", "sp", "lr", "pc"];
    private string State => board.Status().Halted ? "halted" : "running";

    private static uint Number(string s) => s.StartsWith("0x", StringComparison.OrdinalIgnoreCase)
        ? uint.Parse(s.AsSpan(2), NumberStyles.HexNumber, CultureInfo.InvariantCulture)
        : uint.Parse(s, CultureInfo.InvariantCulture);

    private static int? Port(string value) => value == "disabled" ? null : checked((ushort)Number(value));

    public string Execute(string script)
    {
        // The virtual board has no external adapter work area to save. EmberProbe
        // starts both debug and flash sessions with this OpenOCD target setting.
        if (script == "foreach _ep_target [target names] { $_ep_target configure -work-area-backup 1 }" ||
            script == "if {[llength [info commands poll_interval]]} { poll_interval 500 }") return "";
        const string wrapped = "set _ep_rc [catch {";
        int end = script.IndexOf("} _ep_msg]", StringComparison.Ordinal);
        if (script.StartsWith(wrapped, StringComparison.Ordinal) && end >= wrapped.Length)
        {
            var body = script[wrapped.Length..end].Trim();
            if (script.Contains("EP_CONTROL_OK", StringComparison.Ordinal))
            {
                var action = Regex.Match(body, @"\b(halt|resume|reset run); poll;");
                if (!action.Success) throw new NotSupportedException("Unknown probe operation.");
                var expected = Regex.Match(body, "curstate] ne \"(running|halted)\"");
                if (expected.Success && State != expected.Groups[1].Value)
                    return "EP_CONTROL_ERROR Target is no longer " + expected.Groups[1].Value;
                Execute(action.Groups[1].Value);
                return "EP_CONTROL_OK " + State;
            }
            return "EP_OK:" + Execute(body);
        }
        if (script.StartsWith("proc _ep_target_word ", StringComparison.Ordinal))
            return CheckTargetIdentity(script);
        if (script.Contains("_ep_flash_check {", StringComparison.Ordinal))
        {
            var ranges = Regex.Matches(script, @"\{(\d+) (\d+)\}");
            if (ranges.Count == 0) throw new InvalidDataException("Missing flash ranges.");
            foreach (Match match in ranges)
            {
                var start = Number(match.Groups[1].Value);
                var limit = Number(match.Groups[2].Value);
                if (start < board.Profile.Flash.Base || limit <= start || limit > board.Profile.Flash.End)
                    throw new InvalidDataException("EP_FLASH_BOUNDS_ERROR outside board flash");
            }
            Console.Error.WriteLine("EP_FLASH_BOUNDS_OK");
        }
        int program = script.LastIndexOf("_ep_flash_program ", StringComparison.Ordinal);
        if (program >= 0 && script.StartsWith("proc ", StringComparison.Ordinal))
            script = "program " + script[(program + "_ep_flash_program ".Length)..] + " verify reset exit";
        if (script.StartsWith("proc ", StringComparison.Ordinal)) return "";
        if (script.StartsWith("if {$_ep_poll_ok}", StringComparison.Ordinal)) return "EP_KV state " + State;
        if (script.StartsWith("catch { if ", StringComparison.Ordinal))
            return board.Status().Halted ? Registers([]) : "";
        var answers = new List<string>();
        foreach (string command in Split(script, commands: true))
        {
            var result = Single(command.Trim());
            if (!string.IsNullOrEmpty(result)) answers.Add(result);
            if (Shutdown) break;
        }
        return string.Join('\n', answers);
    }

    private string CheckTargetIdentity(string script)
    {
        // EmberProbe's automatic probe selection compares silicon family and
        // unique ID before it runs any debug or flash commands. Read the same
        // registers the selected board exposes to GDB and Tcl.
        uint ReadWord(uint address) => BinaryPrimitives.ReadUInt32LittleEndian(board.Read(address, 4));
        var cpuid = ReadWord(0xe000ed00);
        var idcode = ReadWord(board.Profile.DebugIdAddress);
        var uid = string.Concat(Enumerable.Range(0, board.Profile.Uid.Length)
            .Select(i => ReadWord(board.Profile.UidAddress + (uint)i * 4).ToString("X8")));
        Console.Error.WriteLine($"EP_TARGET_ID cpuid={cpuid:X8} idcode={idcode:X8} uid={uid}");

        var check = Regex.Match(script, @"foreach \{_ep_field _ep_value\} \{([^}]+)\}");
        if (!check.Success) return "";
        var expected = check.Groups[1].Value.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        for (int i = 0; i < expected.Length; i += 2)
        {
            // The probe masks CPU variant/revision and DBGMCU revision when
            // generating the expected values, retaining the entire UID.
            string actual = expected[i] switch
            {
                "cpuid" => (cpuid & 0xff0ffff0).ToString("X8"),
                "idcode" => (idcode & 0x00000fff).ToString("X8"),
                "uid" => uid,
                _ => throw new InvalidDataException("Unknown target identity field.")
            };
            if (i + 1 < expected.Length && actual.Equals(expected[i + 1], StringComparison.OrdinalIgnoreCase)) continue;
            Console.Error.WriteLine("EP_TARGET_MISMATCH " + expected[i]);
            throw new InvalidOperationException("The active SWD board differs from the selected target.");
        }
        return "";
    }

    private static IEnumerable<string> Split(string input, bool commands = false)
    {
        int start = 0, depth = 0;
        bool quoted = false;
        for (int i = 0; i < input.Length; i++)
        {
            char c = input[i];
            if (c == '"' && depth == 0) quoted = !quoted;
            if (quoted) continue;
            if (c == '{') depth++;
            if (c == '}') depth--;
            if (depth != 0 || !(commands ? c is ';' or '\n' : char.IsWhiteSpace(c))) continue;
            if (i > start) yield return input[start..i];
            start = i + 1;
        }
        if (start < input.Length) yield return input[start..];
    }

    private static string Unwrap(string s) => s.Length >= 2 && (s[0], s[^1]) is ('{', '}') or ('"', '"') ? s[1..^1] : s;

    private string Single(string script)
    {
        if (script.StartsWith("catch {", StringComparison.Ordinal) && script.EndsWith('}'))
            return Execute(script[7..^1]);
        if (script.StartsWith("echo ", StringComparison.Ordinal))
        {
            var text = Unwrap(script[5..].Trim());
            if (text.StartsWith('[') && text.EndsWith(']')) return Single(text[1..^1]);
            return text.Replace("[[target current] curstate]", State)
                .Replace("[[target current] cget -endian]", "little").Replace("[target current]", board.Target)
                .Replace("[transport select]", "swd").Replace("[adapter name]", "cmsis-dap");
        }
        script = script.Replace("[target current] ", "").Replace("ocd_read_memory", "read_memory")
            .Replace("ocd_write_memory", "write_memory");
        var words = Split(script).Select(Unwrap).ToArray();
        if (words.Length == 0) return "";
        var args = words[1..];
        switch (words[0])
        {
            case "tcl_port": TclPort = Port(args[0]); return "";
            case "gdb_port": GdbPort = Port(args[0]); return "";
            case "gdb" when args[0] == "port": GdbPort = Port(args[1]); return "";
            case "tcl" when args[0] == "port": TclPort = Port(args[1]); return "";
            case "init": case "noinit": case "bindto": case "telnet_port": case "telnet": case "adapter":
            case "cmsis-dap": case "reset_config": case "gdb_breakpoint_override": case "configure": return "";
            case "shutdown": case "exit": Shutdown = true; return "";
            case "version": return "Open On-Chip Debugger 0.12.0 (SimMaster)";
            case "set" when args.Length == 2 && args[0] == "_ep_sync" && args[1].StartsWith("EP_SYNC_", StringComparison.Ordinal):
                // EmberProbe verifies that only the sync marker, not the preceding
                // return -code exit payload, appears on the server log stream.
                Console.Error.WriteLine(args[1]);
                return args[1];
            case "return": case "set": return args[^1];
            case "target": case "targets": return board.Target;
            case "transport": return "swd";
            case "curstate": case "poll": return State;
            case "halt": case "wait_halt": board.Halt(); return "";
            case "resume": board.Resume(); return "";
            case "step": board.Step(); return "";
            case "reset": board.Reset(args.Length == 0 || args[0] == "run"); return "";
            case "reg": return Registers(args);
            case "dump_image": File.WriteAllBytes(args[0], board.Read(Number(args[1]), checked((int)Number(args[2])))); return "";
            case "program":
                Console.Error.WriteLine("** Programming Started **");
                board.Program(File.ReadAllBytes(args[0]), args.Contains("verify"), args.Contains("reset"));
                Shutdown = args.Contains("exit");
                return "** Programming Finished **";
            case "flash" when args[0] == "write_image":
                board.Program(File.ReadAllBytes(args.Skip(1).First(w => w is not ("erase" or "unlock"))), false, false);
                return "";
            case "flash" when args[0] == "probe": return $"flash size = {board.Profile.Flash.Size / 1024} KiB";
            case "flash" when args[0] == "list": return $"{{name flash target {board.Target} base 0x{board.Profile.Flash.Base:x8} size 0x{board.Profile.Flash.Size:x}}}";
            case "verify_image": board.Program(File.ReadAllBytes(args[0]), true, false, true); return "";
            case "load_image": board.Program(File.ReadAllBytes(args[0]), false, false); return "";
            case "mdw": case "mdh": case "mdb":
                int width = words[0] switch { "mdw" => 32, "mdh" => 16, _ => 8 };
                return Read(Number(args[0]), width, args.Length > 1 ? Number(args[1]) : 1, true);
            case "read_memory": return Read(Number(args[0]), (int)Number(args[1]), Number(args[2]), false);
            case "mwb": case "mwh": case "mww":
                Write(Number(args[0]), words[0] switch { "mww" => 32, "mwh" => 16, _ => 8 }, args[1]);
                return "";
            case "write_memory": Write(Number(args[0]), (int)Number(args[1]), args[2]); return "";
            case "emberprobe_read_scatter":
                if (args[0] == "version") return "1";
                return string.Join('\n', args.Select(region =>
                {
                    var parts = region.Split(' ', StringSplitOptions.RemoveEmptyEntries).Select(Number).ToArray();
                    int size = checked((int)(parts[1] / 8 * parts[2]));
                    return Convert.ToHexString(board.Read(parts[0], size)).ToLowerInvariant();
                }));
            default: throw new NotSupportedException($"Unknown virtual OpenOCD command: {words[0]}");
        }
    }

    private string Registers(string[] args)
    {
        IEnumerable<string> names = args.Length == 0 ? RegisterNames : [args[0]];
        return string.Join('\n', names.Select(name =>
        {
            byte index = checked((byte)Array.IndexOf(RegisterNames, name));
            uint value = board.Register(index, args.Length > 1 && args[1] != "force" ? Number(args[1]) : null);
            return $"{name} (/32): 0x{value:x8}";
        }));
    }

    private string Read(uint addr, int width, uint count, bool display)
    {
        if (width is not (8 or 16 or 32 or 64)) throw new ArgumentOutOfRangeException(nameof(width));
        int size = width / 8;
        var data = board.Read(addr, checked((int)count * size));
        var result = new StringBuilder();
        if (display) result.Append($"0x{addr:x8}: ");
        for (int i = 0; i < data.Length; i += size)
        {
            ulong value = 0;
            for (int j = size - 1; j >= 0; j--) value = (value << 8) | data[i + j];
            if (i != 0) result.Append(' ');
            if (!display) result.Append("0x");
            result.Append(value.ToString("x" + (size * 2)));
        }
        return result.ToString();
    }

    private void Write(uint addr, int width, string words)
    {
        if (width is not (8 or 16 or 32)) throw new ArgumentOutOfRangeException(nameof(width));
        var values = words.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        var data = new byte[values.Length * (width / 8)];
        for (int i = 0; i < values.Length; i++)
        {
            uint value = Number(values[i]);
            for (int b = 0; b < width / 8; b++) data[i * width / 8 + b] = (byte)(value >> (b * 8));
        }
        board.Write(addr, data);
    }
}
