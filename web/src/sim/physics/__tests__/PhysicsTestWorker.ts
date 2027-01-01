import {
  MujocoDirectEngine,
  type MujocoWorkerInbound,
  type MujocoWorkerOutbound,
} from '../MujocoDirectCore';

export abstract class PhysicsTestWorker extends EventTarget implements Worker {
  onmessage: Worker['onmessage'] = null;
  onerror: Worker['onerror'] = null;
  onmessageerror: Worker['onmessageerror'] = null;

  reply(data: MujocoWorkerOutbound): void {
    this.onmessage?.(new MessageEvent('message', { data }));
  }

  abstract postMessage(message: MujocoWorkerInbound): void;
  abstract terminate(): void;
}

/**
 * In-process synchronous-step bridge wrapping the REAL `MujocoDirectEngine` WASM instance
 * as a Web Worker so `WebLocalSession` + `PhysicsBridge` can be tested end-to-end in Vitest.
 */
export class InProcessRealMujocoWorker extends PhysicsTestWorker {
  readonly engine = new MujocoDirectEngine();
  private loadPromise: Promise<void> = Promise.resolve();

  postMessage(msg: MujocoWorkerInbound): void {
    switch (msg.type) {
      case 'load-scene':
        this.loadPromise = this.engine.loadScene(msg).then((resp) => {
          this.reply(resp);
        });
        break;
      case 'step': {
        const resp = this.engine.step(msg);
        if (resp) {
          this.reply(resp);
        }
        break;
      }
      case 'set-pose':
        this.engine.setPose(msg);
        break;
      case 'dispose':
        this.engine.dispose();
        break;
    }
  }

  async waitForSceneLoaded(): Promise<void> {
    await this.loadPromise;
  }

  terminate(): void {
    this.engine.dispose();
  }
}
