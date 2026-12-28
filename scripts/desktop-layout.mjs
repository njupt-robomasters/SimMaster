import path from 'node:path';

// Keep the relative .NET apphost path and the desktop packager in lockstep.
export function desktopLayout(stageDir, spec) {
  const isBundle = spec.platformDir === 'macos';
  const bundle = isBundle ? path.join(stageDir, 'SimMaster.app') : null;
  const contents = bundle ? path.join(bundle, 'Contents') : stageDir;
  const resources = path.join(contents, isBundle ? 'Resources' : 'resources');
  const runtime = path.join(resources, 'runtime');
  const proxyRoot = isBundle ? runtime : stageDir;
  return {
    bundle, contents, resources, runtime, proxyRoot,
    app: path.join(resources, 'app'),
    engine: path.join(runtime, 'engine'),
    legal: isBundle ? resources : stageDir,
    proxy: path.join(proxyRoot, 'openocd_proxy'),
    executable: path.join(contents, ...(isBundle ? ['MacOS'] : []), spec.exeName || (spec.platformDir === 'windows' ? 'SimMaster.exe' : 'SimMaster')),
    usbip: !isBundle,
    nativeRender: !isBundle,
    qemuBin: spec.platformDir === 'windows' ? 'qemu-system-arm.exe' : 'qemu-system-arm',
  };
}

export function desktopProxyAssembly(spec) {
  const { proxy, engine } = desktopLayout('.', spec);
  const relative = path.relative(path.join(proxy, 'bin'), path.join(engine, 'SimMaster.OpenOcd.dll'));
  return relative.split(path.sep).join('/');
}
