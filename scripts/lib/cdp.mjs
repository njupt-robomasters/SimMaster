import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const KEY_CODES = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  ShiftLeft: 16,
  ShiftRight: 16,
  ControlLeft: 17,
  ControlRight: 17,
  AltLeft: 18,
  AltRight: 18,
  Escape: 27,
  Space: 32,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
  F1: 112,
  F2: 113,
  F3: 114,
  F4: 115,
  F5: 116,
  F6: 117,
  F7: 118,
  F8: 119,
  F9: 120,
  F10: 121,
  F11: 122,
  F12: 123,
};

export function resolveKeyEvent(code) {
  let key;
  if (code.startsWith('Key')) key = code.slice(3).toLowerCase();
  else if (code.startsWith('Digit')) key = code.slice(5);
  else if (code === 'Space') key = ' ';
  else if (code === 'ShiftLeft' || code === 'ShiftRight') key = 'Shift';
  else if (code === 'ControlLeft' || code === 'ControlRight') key = 'Control';
  else if (code === 'AltLeft' || code === 'AltRight') key = 'Alt';
  else key = code;

  let keyCode = KEY_CODES[code];
  if (keyCode === undefined) {
    if (code.startsWith('Key') || code.startsWith('Digit')) keyCode = code.slice(-1).charCodeAt(0);
    else keyCode = 0;
  }
  return { key, keyCode };
}

export function findChromeExecutable({ allowEdge = true } = {}) {
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ...(allowEdge ? ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'] : []),
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    ...(allowEdge ? [
      'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    ] : []),
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  const binary = candidates.find((file) => file && existsSync(file));
  if (!binary) {
    throw Error(
      allowEdge
        ? 'Chrome or Edge was not found. Set CHROME_BIN to the installed executable.'
        : 'Chrome not found. Set CHROME_BIN.',
    );
  }
  return path.resolve(binary);
}

export function killProcessTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 5000,
    });
    if (result.status !== 0) child.kill('SIGKILL');
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
}

/** Chrome's --remote-debugging-pipe uses NUL-delimited UTF-8 on descriptors 3 and 4. */
export class PipeCdpClient {
  #input;
  #id = 0;
  #sessionId;
  #pending = new Map();
  #error;
  #onEvent;

  constructor(input, output) {
    this.#input = input;
    const failed = (error) => this.disconnect(error);
    input.on('error', failed);
    output.on('error', failed);
    output.on('close', () => this.disconnect(new Error('Chrome closed the CDP pipe')));
    let buffer = '';
    output.setEncoding('utf8').on('data', (part) => {
      buffer += part;
      let end;
      while ((end = buffer.indexOf('\0')) >= 0) {
        const json = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          this.#receive(JSON.parse(json));
        } catch (error) {
          this.disconnect(error);
          return;
        }
      }
    });
  }

  #receive(message) {
    if (message.id) {
      const entry = this.#pending.get(message.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.#pending.delete(message.id);
      if (message.error) entry.reject(new Error(`CDP ${entry.method}: ${message.error.message}`));
      else entry.resolve(message.result);
    } else if (!this.#sessionId || message.sessionId === this.#sessionId) {
      this.#onEvent?.(message);
    }
  }

  onEvent(fn) {
    this.#onEvent = fn;
  }

  get closed() {
    return Boolean(this.#error);
  }

  disconnect(error) {
    this.#error ??= error;
    for (const entry of this.#pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(this.#error);
    }
    this.#pending.clear();
  }

  send(method, params = {}, timeoutMs = 30000, sessionId = this.#sessionId) {
    if (this.closed) return Promise.reject(this.#error);
    const id = ++this.#id;
    const packet = JSON.stringify({ id, method, params, sessionId });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.disconnect(new Error(`CDP timeout after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      this.#pending.set(id, { method, resolve, reject, timer });
      this.#input.write(packet + '\0');
    });
  }

  async attach(viewport) {
    const { targetInfos } = await this.send('Target.getTargets');
    const page = targetInfos.find((t) => t.type === 'page' && t.url === 'about:blank') ??
      await this.send('Target.createTarget', { url: 'about:blank' });
    const session = await this.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    this.#sessionId = session.sessionId;
    for (const domain of ['Page', 'Runtime', 'Log', 'Network']) await this.send(domain + '.enable');
    await this.send('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1, mobile: false });
    await this.send('Emulation.setLocaleOverride', { locale: 'zh-CN' });
    await this.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  }

  async eval(expression, timeoutMs) {
    const { exceptionDetails, result } = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    }, timeoutMs);
    if (exceptionDetails) {
      const detail = exceptionDetails.exception?.description || exceptionDetails.text;
      throw new Error(`Runtime.evaluate exception: ${detail}`);
    }
    return result.value;
  }

  async dispatchKey(code, type) {
    const { key, keyCode } = resolveKeyEvent(code);
    await this.send('Input.dispatchKeyEvent', {
      type,
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
    });
  }

  async pressKey(code, holdMs = 60) {
    await this.dispatchKey(code, 'keyDown');
    await sleep(holdMs);
    await this.dispatchKey(code, 'keyUp');
  }

  async screenshotBuffer() {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    return Buffer.from(data, 'base64');
  }

  async screenshot(outFile) {
    const png = await this.screenshotBuffer();
    await writeFile(outFile, png);
    return png.byteLength;
  }
}

/** WebSocket-based CDP client that rejects pending commands immediately on close/error. */
export class WsCdpClient {
  #socket;
  #id = 0;
  #pending = new Map();
  #error = null;
  #onEvent;

  constructor(socket, onEvent = null) {
    this.#socket = socket;
    this.#onEvent = onEvent;
    socket.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id) {
        const entry = this.#pending.get(msg.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.#pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`${entry.method}: ${msg.error.message}`));
        else entry.resolve(msg.result);
        return;
      }
      this.#onEvent?.(msg);
    });
    socket.addEventListener('error', () => this.disconnect(new Error('CDP WebSocket error')));
    socket.addEventListener('close', () => this.disconnect(new Error('CDP WebSocket closed')));
  }

  get socket() {
    return this.#socket;
  }

  get closed() {
    return Boolean(this.#error) || this.#socket.readyState !== WebSocket.OPEN;
  }

  disconnect(error) {
    this.#error ??= error;
    for (const entry of this.#pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(this.#error);
    }
    this.#pending.clear();
  }

  call(method, params = {}, timeoutMs = 10000) {
    if (this.#error) return Promise.reject(this.#error);
    if (this.#socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP WebSocket is not open for ' + method));
    }
    return new Promise((resolve, reject) => {
      const id = ++this.#id;
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error('CDP timed out: ' + method));
      }, timeoutMs);
      this.#pending.set(id, { method, resolve, reject, timer });
      this.#socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.#socket.close();
  }
}
