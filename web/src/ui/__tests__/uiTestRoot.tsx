import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { expect } from 'vitest';
import { I18nProvider, type LanguagePreference } from '@/i18n';

// Keep the bundled translations and let the provider finish its normal async load.
const loadDictionary = async () => ({});

/** Pass null for a component such as App that supplies its own provider. */
export async function renderUi(
  root: Root,
  node: ReactElement,
  language: LanguagePreference | null = 'zh-CN',
) {
  await act(async () => {
    root.render(language === null ? node : (
      <I18nProvider language={language} loadDictionary={loadDictionary}>
        {node}
      </I18nProvider>
    ));
  });
}

/** Repeated mounts update the same component until the test explicitly unmounts it. */
export function createUiTestRoot() {
  let mounted: { host: HTMLDivElement; root: Root } | undefined;

  async function mount(node: ReactElement, language?: LanguagePreference | null) {
    if (!mounted) {
      const host = document.body.appendChild(document.createElement('div'));
      mounted = { host, root: createRoot(host) };
    }
    const { host, root } = mounted;
    await renderUi(root, node, language);
    return host;
  }

  async function unmount() {
    if (!mounted) return;
    const { host, root } = mounted;
    try {
      await act(async () => root.unmount());
    } finally {
      host.remove();
      mounted = undefined;
    }
  }

  return { mount, unmount };
}

export async function click(el: Element | null) {
  expect(el).not.toBeNull();
  await act(async () => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

export function setRangeValue(input: HTMLInputElement | null, value: string) {
  expect(input).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input!.dispatchEvent(new Event('input', { bubbles: true }));
    input!.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
