import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Compare the actual SDK headers with every managed struct offset. The compiler
// validates the target ABI without running or linking any generated executable.
const fields = {
  Model: 'nq nv nu nbody njnt ngeom nmocap opt.timestep body_parentid body_rootid body_mocapid body_mass jnt_qposadr jnt_dofadr jnt_bodyid jnt_range geom_contype geom_conaffinity geom_bodyid geom_size geom_aabb geom_rbound geom_friction actuator_trnid actuator_ctrllimited',
  Data: 'ncon time qpos qvel qacc_warmstart ctrl mocap_pos mocap_quat xpos xquat xmat contact',
  Contact: 'dist frame geom1 geom2',
};

export function verifyMujocoAbi(sdk) {
  const headerRoot = path.join(sdk, 'include');
  const source = fileURLToPath(new URL('../backend/SimMaster.Physics/MujocoNative.cs', import.meta.url));
  const constants = [...fs.readFileSync(source, 'utf8').matchAll(/public const int (Off\w+|SizeOf\w+|ExpectedHeaderVersion) = (\d+);/g)];
  const checks = new Map([['expectedheaderversion', 'mjVERSION_HEADER']]);
  for (const [type, names] of Object.entries(fields)) {
    checks.set('sizeof' + type.toLowerCase(), `sizeof(mj${type})`);
    for (const name of names.split(' ')) {
      const key = 'off' + type.toLowerCase() + name.replace(/[._]/g, '');
      checks.set(key, `offsetof(mj${type}, ${name})`);
    }
  }
  const lines = ['#include <stddef.h>', '#include <mujoco/mujoco.h>'];
  for (const [, symbol, value] of constants) {
    const key = symbol.toLowerCase();
    const expression = checks.get(key);
    if (!expression) throw new Error(`No native ABI field defined for ${symbol}.`);
    lines.push(`_Static_assert(${expression} == ${value}, "${symbol}");`);
    checks.delete(key);
  }
  if (checks.size) throw new Error(`Missing MuJoCo ABI constants: ${[...checks.keys()].join(', ')}`);
  execFileSync(process.env.CC || 'cc', ['-std=c11', '-fsyntax-only', '-I', headerRoot, '-x', 'c', '-'], {
    input: lines.join('\n') + '\n',
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  console.log(`[build-engine] MuJoCo header ABI verified (${constants.length} checks, ${process.platform}/${process.arch}).`);
}
