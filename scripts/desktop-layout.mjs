import path from 'node:path';

export function desktopLayout(stageDir, spec) {
  const isBundle = spec.platformDir === 'macos';
  const bundle = isBundle ? path.join(stageDir, 'SimMaster.app') : null;
  const contents = bundle ? path.join(bundle, 'Contents') : stageDir;
  const resources = path.join(contents, isBundle ? 'Resources' : 'resources');
  const engine = path.join(resources, 'engine');
  return {
    bundle, contents, resources, engine,
    app: path.join(resources, 'app'),
    runtime: path.join(engine, 'runtime'),
    firmware: path.join(resources, 'firmware', 'original'),
    legal: isBundle ? resources : stageDir,
    proxy: path.join(engine, 'openocd_proxy'),
    executable: path.join(contents, ...(isBundle ? ['MacOS'] : []), spec.exeName || (spec.platformDir === 'windows' ? 'SimMaster.exe' : 'SimMaster')),
    qemuBin: spec.platformDir === 'windows' ? 'qemu-system-arm.exe' : 'qemu-system-arm',
  };
}
