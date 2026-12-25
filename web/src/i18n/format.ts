/**
 * Template formatter compatible with SimMaster's positional placeholders
 * (`{0}`, `{1}`) and numeric format specifiers (`{0:F1}`, `{0:F0}`, `{0:0}`, `{0:P0}`).
 */
export function formatTemplate(template: string, args: ReadonlyArray<unknown>): string {
  if (!args.length) return template;
  return template.replace(/\{(\d+)(?::([A-Za-z0-9.]+))?\}/g, (match, indexStr: string, spec?: string) => {
    const index = Number(indexStr);
    if (index < 0 || index >= args.length) return match;
    const value = args[index];
    if (value === null || value === undefined) return '';
    if (!spec) return String(value);

    const num = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(num)) return String(value);

    const fixedMatch = /^F(\d+)$/i.exec(spec);
    if (fixedMatch) {
      return num.toFixed(Number(fixedMatch[1]));
    }
    const percentMatch = /^P(\d+)$/i.exec(spec);
    if (percentMatch) {
      return `${(num * 100).toFixed(Number(percentMatch[1]))}%`;
    }
    if (/^0+$/.test(spec)) {
      return Math.round(num).toString().padStart(spec.length, '0');
    }
    if (/^0\.(0+)$/.test(spec)) {
      return num.toFixed(spec.length - 2);
    }
    return String(value);
  });
}
