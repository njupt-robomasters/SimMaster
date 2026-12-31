import { writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

/** Chrome's --remote-debugging-pipe uses NUL-delimited UTF-8 on descriptors 3 and 4. */
export class CdpClient {
  #input;
  #id = 0;
  #sessionId;
  #pending = new Map();
  #error;
  #onEvent;

  constructor(input, output) {
    this.#input = input;
    const failed = error => this.disconnect(error);
    input.on('error', failed);
    output.on('error', failed);
    output.on('close', () => this.disconnect(new Error('Chrome closed the CDP pipe')));
    let buffer = '';
    output.setEncoding('utf8').on('data', part => {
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
    } else if (message.sessionId === this.#sessionId) {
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

  send(method, params = {}, timeoutMs = 30000) {
    if (this.closed) return Promise.reject(this.#error);
    const id = ++this.#id;
    const packet = JSON.stringify({ id, method, params, sessionId: this.#sessionId });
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
    const page = targetInfos.find(t => t.type === 'page' && t.url === 'about:blank') ??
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
      expression, awaitPromise: true, returnByValue: true,
    }, timeoutMs);
    if (exceptionDetails) {
      const detail = exceptionDetails.exception?.description || exceptionDetails.text;
      throw new Error(`Runtime.evaluate exception: ${detail}`);
    }
    return result.value;
  }

  async dispatchKey(code, type) {
    const key = code.startsWith('Key') ? code.slice(-1).toLowerCase() : code;
    const keyCode = { Escape: 27, ArrowLeft: 37, ArrowRight: 39 }[code] ?? code.slice(-1).charCodeAt(0);
    await this.send('Input.dispatchKeyEvent', {
      type, key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode,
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
