import React from 'react';
import type { ArenaId } from '@/contracts';

interface F12ShortcutsHelpModalProps {
  arenaId: ArenaId;
  hudScale?: number;
}

export function F12ShortcutsHelpModal({ arenaId, hudScale = 1 }: F12ShortcutsHelpModalProps) {
  const damage = arenaId === 'rmuc2027_7v7' ? '总伤害量和发射飞镖数' : '总伤害量';
  const shortcuts = [
    ['P', '设置面板，可设置客户端ID、鼠标灵敏度、自定义数据、准星等'],
    ['~', '显示机器人模块状态、各项扣血值及所占比例等'],
    ['Tab', `显示比赛中双方的机器人状态、性能体系属性、等级血量、${damage}等信息`],
    ['O / I', '加弹界面，需要识别补给区RFID卡'],
  ];

  return (
    <div
      className="pointer-events-none fixed inset-0 z-[45] flex items-center justify-center p-4"
      data-official-aux-panel="f12"
      role="region"
      aria-label="帮助提示"
    >
      <div
        className="w-[820px] max-w-[94vw] rounded-[6px] border border-[#8AA8C4]/40 bg-[#0C121C]/90 px-6 py-5 text-[#F1F6FC] shadow-2xl"
        style={{ transform: `scale(${hudScale})` }}
      >
        <h2 className="mb-5 text-[16px] font-bold">帮助提示</h2>
        <div className="grid grid-cols-2 gap-x-8 gap-y-6">
          {shortcuts.map(([key, description]) => (
            <div key={key} data-shortcut-key={key} className="flex items-start gap-3">
              <kbd className="flex h-8 min-w-[58px] shrink-0 items-center justify-center rounded border border-[#63809F] bg-[#1A2535] font-mono text-sm font-bold">
                {key}
              </kbd>
              <span className="text-sm leading-relaxed">{description}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
