/// <reference lib="webworker" />

import {
  MujocoDirectEngine,
  type MujocoWorkerInbound,
  type MujocoWorkerOutbound,
  type WorkerDisposeRequest,
  type WorkerLoadSceneRequest,
  type WorkerResetPoseRequest,
  type WorkerSceneLoadedResponse,
  type WorkerStateResponse,
  type WorkerStepRequest,
} from './MujocoDirectCore';

export type {
  MujocoWorkerInbound,
  MujocoWorkerOutbound,
  WorkerDisposeRequest,
  WorkerLoadSceneRequest,
  WorkerResetPoseRequest,
  WorkerSceneLoadedResponse,
  WorkerStateResponse,
  WorkerStepRequest,
};

const engine = new MujocoDirectEngine();

self.onmessage = (ev: MessageEvent<MujocoWorkerInbound>) => {
  const msg = ev.data;
  switch (msg.type) {
    case 'load-scene':
      void engine.loadScene(msg).then((resp) => {
        self.postMessage(resp);
      });
      break;
    case 'step': {
      const resp = engine.step(msg);
      if (resp) self.postMessage(resp);
      break;
    }
    case 'set-pose':
      engine.setPose(msg);
      break;
    case 'dispose':
      engine.dispose();
      break;
  }
};
