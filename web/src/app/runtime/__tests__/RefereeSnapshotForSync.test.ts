import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { sanitizeMatchSnapshotForRefereeSync } from '../RefereeSnapshotForSync';

const protocol = readFileSync(resolve(
  dirname(fileURLToPath(import.meta.url)), '../../../../../backend/SimMaster.Engine/Protocol/EngineProtocol.cs',
), 'utf8');

function dtoFields(name: string): string[] {
  const params = protocol.split(`record ${name}(`)[1].split(');')[0];
  return params.split(',').map((param) => {
    const key = param.split('=')[0].trim().split(/\s+/).at(-1)!;
    return key[0].toLowerCase() + key.slice(1);
  }).sort();
}

it('sends all Engine referee fields and excludes client-only histories and aim telemetry', () => {
  const ref = new RefereeEngine2027('rmuc2027_7v7');
  ref.setCustomUiGraphics([{
    name: 13, type: 7, layer: 5, color: 2, width: 2, x: 10, y: 50,
    endX: 0, endY: 0, radius: 0, startAngle: 0, endAngle: 0, fontSize: 14, text: '测试',
  }]);
  const source = { ...ref.getSnapshot(), autoAimTelemetry: { target: 3 }, redDartInfo: 2, blueDartInfo: 4 };
  const payload = sanitizeMatchSnapshotForRefereeSync(source);
  expect(Object.keys(payload).sort()).toEqual(dtoFields('MatchSnapshotDto'));
  expect(Object.keys(payload.robots[0]).sort()).toEqual(dtoFields('MatchRobotSnapshotDto'));
  expect(payload.robots[0]).not.toHaveProperty('damageBreakdown');
  expect(payload.customUiGraphics).toEqual(source.customUiGraphics);
  expect(payload.robots.map((r) => r.robotId)).toEqual(source.robots.map((r) => r.robotId));
  expect(JSON.stringify(payload).length).toBeLessThan(JSON.stringify(source).length);
});
