import React from 'react';

export interface F12ShortcutsHelpModalProps {
  hudScale?: number;
}

export interface ShortcutReferenceItem {
  keyCap: string;
  title: string;
  description: string;
  category: 'match' | 'system';
}

export const OFFICIAL_SHORTCUTS_REFERENCE: readonly ShortcutReferenceItem[] = [
  {
    keyCap: 'P',
    title: '设置面板',
    description: '席位登录、性能体系、灵敏度、准心与显示设置',
    category: 'match',
  },
  {
    keyCap: 'O / I',
    title: '17mm/42mm 补给兑换',
    description: '在补给区兑换 17mm 或 42mm 允许发弹量',
    category: 'match',
  },
  {
    keyCap: 'H',
    title: '远程兑换',
    description: '脱战状态远程兑换血量或弹丸，确认后 6 秒生效',
    category: 'match',
  },
  {
    keyCap: 'F',
    title: '长按开启能量机关',
    description: '存活步兵长按 1 秒开启小能量机关或大能量机关',
    category: 'match',
  },
  {
    keyCap: 'F1',
    title: '买活',
    description: '阵亡期间消耗队伍金币立即复活',
    category: 'match',
  },
  {
    keyCap: 'Y / N',
    title: '确认/取消',
    description: '补给兑换、远程兑换与复活界面快捷确认或取消',
    category: 'match',
  },
  {
    keyCap: 'Tab',
    title: '对局属性总览',
    description: '按住查看双方机器人血量、功率、热量冷却与伤害对比',
    category: 'system',
  },
  {
    keyCap: '~',
    title: '伤害与模块状态',
    description: '按住查看受伤害量占比及裁判系统各模块在线状态',
    category: 'system',
  },
  {
    keyCap: 'M',
    title: '战术大地图',
    description: '开关或按住展开战术大地图，点击地图标点与战术路径',
    category: 'system',
  },
  {
    keyCap: '1-5',
    title: '切换视角',
    description: '快速切换第一人称、第三人称与自由观测视角',
    category: 'system',
  },
  {
    keyCap: 'F9',
    title: '实时示波器',
    description: '开启或关闭实时遥测波形示波器面板',
    category: 'system',
  },
  {
    keyCap: 'F11',
    title: '全屏',
    description: '在全屏与窗口显示模式间切换',
    category: 'system',
  },
  {
    keyCap: 'ESC',
    title: '返回菜单',
    description: '关闭当前弹窗或唤起返回主菜单确认窗口',
    category: 'system',
  },
] as const;

function ShortcutCard({ item }: { item: ShortcutReferenceItem }) {
  return (
    <div
      className="flex items-start gap-3 rounded-[4px] border border-[#2C3C50]/85 bg-[#121A26]/75 px-3 py-2.5"
      data-shortcut-key={item.keyCap}
    >
      <span className="inline-flex h-[28px] min-w-[54px] shrink-0 items-center justify-center rounded-[4px] border border-[#4E647D] bg-[#1A2535] px-2 font-mono text-[12.5px] font-bold text-[#F4F8FC] shadow-inner">
        {item.keyCap}
      </span>
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-[13.5px] font-bold leading-snug text-[#F2F6FA]">{item.title}</span>
        <span className="text-[11.5px] leading-snug text-[#9AB0C7]">{item.description}</span>
      </div>
    </div>
  );
}

/**
 * Official RoboMaster Student Client Hold-`F12` Shortcuts Quick-Reference modal.
 */
export function F12ShortcutsHelpModal({ hudScale = 1 }: F12ShortcutsHelpModalProps) {
  const matchItems = OFFICIAL_SHORTCUTS_REFERENCE.filter((i) => i.category === 'match');
  const systemItems = OFFICIAL_SHORTCUTS_REFERENCE.filter((i) => i.category === 'system');

  return (
    <div
      className="pointer-events-none fixed inset-0 z-[45] flex items-center justify-center p-4"
      style={{ zIndex: 45 }}
      data-official-aux-panel="f12"
      role="region"
      aria-label="帮助提示 · 快捷键速查"
    >
      <div
        className="w-[820px] max-w-[94vw] overflow-hidden rounded-[6px] text-[#F1F6FC]"
        style={{
          transform: `scale(${hudScale})`,
          transformOrigin: 'center center',
          background: 'rgba(12, 18, 28, 0.92)',
          border: '1px solid rgba(138, 168, 196, 0.38)',
          boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.06), 0 24px 56px rgba(2, 6, 14, 0.78)',
          backdropFilter: 'blur(8px)',
          WebkitBackdropFilter: 'blur(8px)',
        }}
      >
        <div
          className="flex items-center justify-between border-b border-[#2C3E53] px-5 py-3"
          style={{ background: 'rgba(17, 25, 38, 0.88)' }}
        >
          <div className="flex items-baseline gap-2.5">
            <h2 className="text-[16px] font-bold text-[#F5F9FD]">帮助提示</h2>
            <span className="text-[12px] text-[#95ABC4]">快捷键速查</span>
          </div>
          <span className="font-mono text-[11.5px] text-[#B7C8DB]">松开 F12 键收起面板</span>
        </div>

        <div className="grid grid-cols-2 gap-4 p-4">
          <div className="flex flex-col gap-2">
            <div className="px-0.5 text-[11px] font-semibold tracking-wider text-[#95ABC4]">
              对局与裁判交互
            </div>
            {matchItems.map((item) => (
              <ShortcutCard key={item.keyCap} item={item} />
            ))}
          </div>

          <div className="flex flex-col gap-2">
            <div className="px-0.5 text-[11px] font-semibold tracking-wider text-[#95ABC4]">
              信息面板与系统控制
            </div>
            {systemItems.map((item) => (
              <ShortcutCard key={item.keyCap} item={item} />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
