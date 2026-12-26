// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VersionUpdatedModal } from '../VersionUpdatedModal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let hostEl: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: React.ReactElement): HTMLDivElement {
  hostEl = document.createElement('div');
  document.body.appendChild(hostEl);
  root = createRoot(hostEl);
  act(() => {
    root!.render(node);
  });
  return hostEl;
}

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  if (hostEl) {
    hostEl.remove();
    hostEl = null;
  }
});

describe('VersionUpdatedModal', () => {
  it('renders nothing and ignores Enter when open is false', () => {
    const onConfirm = vi.fn();
    const container = mount(<VersionUpdatedModal open={false} onConfirm={onConfirm} />);

    expect(container.innerHTML).toBe('');
    expect(container.querySelector('[data-version-updated-modal]')).toBeNull();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('renders minimalist rounded dark-glass modal with exact copy, no cache wording, and single 确定 button', () => {
    const onConfirm = vi.fn();
    const container = mount(<VersionUpdatedModal open={true} onConfirm={onConfirm} />);

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    expect(dialog?.className).toContain('z-[130]');
    expect(dialog?.className).toContain('backdrop-blur');

    const text = container.textContent ?? '';
    expect(text).toContain('版本已更新');
    expect(text).toContain('当前版本已更新，已返回主菜单。');
    expect(text).not.toContain('缓存');
    expect(text).not.toContain('取消');
    expect(container.innerHTML).not.toContain('clip-path');

    const buttons = Array.from(container.querySelectorAll('button'));
    expect(buttons).toHaveLength(1);
    expect(buttons[0].textContent?.trim()).toBe('确定');
    expect(buttons[0].hasAttribute('data-version-updated-confirm')).toBe(true);
  });

  it('fires onConfirm cleanly on click and Enter, and does not dismiss on Escape', () => {
    const onConfirm = vi.fn();
    const container = mount(<VersionUpdatedModal open={true} onConfirm={onConfirm} />);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onConfirm).not.toHaveBeenCalled();

    const confirmBtn = container.querySelector('[data-version-updated-confirm]');
    expect(confirmBtn).not.toBeNull();
    act(() => {
      confirmBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });
});
