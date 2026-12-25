import React from 'react';

export function App() {
  return (
    <div className="w-full h-full flex flex-col items-center justify-center sm-tactical-grid text-slate-100 p-6">
      <div className="sm-glass rounded-xl p-8 max-w-lg w-full text-center space-y-4">
        <img src="./assets/images/brand/emblem.png" alt="SimMaster" className="w-16 h-16 mx-auto" />
        <h1 className="text-2xl font-bold tracking-wider">SIMMASTER 2027</h1>
        <p className="text-sm text-slate-400">
          Web / Electron 跨平台仿真平台环境已就绪，核心模块正在持续部署中……
        </p>
        <div className="text-xs font-mono text-sky-400 bg-slate-950/70 rounded px-3 py-2 border border-sky-500/20">
          Wave 0 Bootstrap · Asset Manifest &amp; Preview Server Online
        </div>
      </div>
    </div>
  );
}
