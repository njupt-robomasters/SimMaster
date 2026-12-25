using System.Runtime.CompilerServices;

namespace SimMaster.Core;

public static class TaskExtensions
{
    public static void Observe(this Task task, RollingLogger? logger, string category,
        [CallerMemberName] string operation = "")
    {
        if (!task.IsCompletedSuccessfully) _ = ReportAsync(task, logger, category, operation);
    }

    private static async Task ReportAsync(Task task, RollingLogger? logger, string category, string operation)
    {
        try { await task.ConfigureAwait(false); }
        catch (OperationCanceledException) when (task.IsCanceled) { return; }
        catch (Exception error)
        {
            if (logger is null) Console.Error.WriteLine($"[{category}] {operation}: {error}");
            else logger.Error(category, $"{operation} failed: {error.Message}", error);
        }
    }
}
