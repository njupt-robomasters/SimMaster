/// <reference lib="webworker" />

import {
  MujocoDirectEngine,
  type MujocoWorkerInbound,
  type MujocoWorkerOutbound,
  type WorkerDisposeRequest,
  type WorkerLoadSceneRequest,
  type WorkerObstaclePush,
  type WorkerResetPoseRequest,
  type WorkerRobotObstacle,
  type WorkerSceneLoadedResponse,
  type WorkerStateResponse,
  type WorkerStepRequest,
} from './MujocoDirectCore';
import { collectColliderTransferables } from './ArenaBallisticsCollider';

export type {
  MujocoWorkerInbound,
  MujocoWorkerOutbound,
  WorkerDisposeRequest,
  WorkerLoadSceneRequest,
  WorkerObstaclePush,
  WorkerResetPoseRequest,
  WorkerRobotObstacle,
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
        const transferables = collectColliderTransferables(resp.arenaCollider);
        if (transferables.length > 0) {
          self.postMessage(resp, transferables);
        } else {
          self.postMessage(resp);
        }
      });
      break;
    case 'step': {
      const resp = engine.step(msg);
      if (resp) {
        if (resp.dynamicPropTransforms?.buffer instanceof ArrayBuffer) {
          self.postMessage(resp, [resp.dynamicPropTransforms.buffer]);
        } else {
          self.postMessage(resp);
        }
      }
      break;
    }
    case 'sync-props': {
      const dynamicPropTransforms = engine.syncPropTransforms(msg.props);
      const response: MujocoWorkerOutbound = { type: 'prop-transforms', requestId: msg.requestId, dynamicPropTransforms };
      self.postMessage(response, dynamicPropTransforms ? [dynamicPropTransforms.buffer] : []);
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
