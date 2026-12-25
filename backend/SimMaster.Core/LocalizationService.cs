using System.Globalization;
using System.Text.Json;

namespace SimMaster.Core;

public static class LocalizationService
{
    public static IReadOnlyDictionary<string, string> Chinese { get; } = Load("zh-CN");
    public static IReadOnlyDictionary<string, string> English { get; } = Load("en-US");
    private static volatile bool _english;
    public static string Locale => _english ? "en-US" : "zh-CN";

    private static Dictionary<string, string> Load(string locale)
    {
        using var input = typeof(LocalizationService).Assembly.GetManifestResourceStream($"SimMaster.i18n.{locale}.json")
            ?? throw new InvalidDataException($"Missing locale {locale}");
        return JsonSerializer.Deserialize<Dictionary<string, string>>(input)!;
    }

    public static IReadOnlyDictionary<string, string> Current => _english ? English : Chinese;

    public static bool UsesEnglish(AppLanguage language, CultureInfo culture) => language switch
    {
        AppLanguage.EnUs => true,
        AppLanguage.ZhCn => false,
        _ => culture.TwoLetterISOLanguageName != "zh"
    };

    public static void SetLanguage(AppLanguage language) => _english = UsesEnglish(language, CultureInfo.CurrentUICulture);

    public static string Choose(string chinese, string english) =>
        _english && !string.IsNullOrEmpty(english) ? english : chinese;

    public static string Get(string key)
    {
        if (_english && English.TryGetValue(key, out var translated)) return translated;
        return Chinese.TryGetValue(key, out var original) ? original : key;
    }

    public static string Format(string key, params object?[] args) => string.Format(CultureInfo.CurrentCulture, Get(key), args);
}

/// Room history keeps both renderings so clients can switch languages during a match.
public readonly record struct RoomMessage(string Chinese, string English)
{
    public string Text => LocalizationService.Choose(Chinese, English);
    public bool IsEmpty => string.IsNullOrWhiteSpace(Chinese) && string.IsNullOrWhiteSpace(English);

    public static RoomMessage Get(string key) => new(LocalizationService.Chinese[key], LocalizationService.English[key]);

    public static RoomMessage Format(string key, params object[] args)
    {
        string Render(IReadOnlyDictionary<string, string> catalog, bool english)
        {
            var values = args.Select(arg => arg switch
            {
                RoomMessage message => english ? message.English : message.Chinese,
                RobotSlotId slot when RobotRoster2027.FindDescriptor(slot) is { } robot =>
                    $"{catalog[robot.IsRed ? "common.Red" : "common.Blue"]} {robot.Number} {catalog[robot.RoleKey]}",
                _ => arg
            }).ToArray();
            return string.Format(CultureInfo.InvariantCulture, catalog[key], values);
        }
        return new(Render(LocalizationService.Chinese, false), Render(LocalizationService.English, true));
    }
}
