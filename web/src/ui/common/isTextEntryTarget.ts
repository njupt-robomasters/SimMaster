const NON_TEXT_INPUT_TYPES = new Set([
  'range',
  'checkbox',
  'radio',
  'button',
  'submit',
  'reset',
]);

export interface TextEntryTargetOptions {
  /** Whether `<select>` counts as an active form control (default `true`). */
  includeSelect?: boolean;
}

/**
 * Single-source text/form input focus guard shared across UI overlays, hotkeys, and input adapters.
 * Covers text-like `<input>`, `<textarea>`, `<select>`, `contentEditable`, and `[role="textbox"]`,
 * while allowing sliders, switches, checkboxes, radios, and buttons to forward panel shortcuts.
 */
export function isTextEntryTarget(
  target: EventTarget | null,
  options?: TextEntryTargetOptions,
): boolean {
  if (!target || typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) {
    return false;
  }
  if (target.isContentEditable) return true;
  const tag = target.tagName?.toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'SELECT') return options?.includeSelect !== false;
  if (tag === 'INPUT') {
    const inputType = (target as HTMLInputElement).type?.toLowerCase() ?? 'text';
    return !NON_TEXT_INPUT_TYPES.has(inputType);
  }
  return typeof target.getAttribute === 'function' && target.getAttribute('role') === 'textbox';
}
