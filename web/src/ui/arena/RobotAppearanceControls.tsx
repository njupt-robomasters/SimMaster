import type { RobotCncFinish, RobotPlateFinish } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { NativeSegmentedSelector } from './arenaTheme';

export function RobotAppearanceControls() {
  const english = useI18n().language === 'en-US';
  const appearance = useAppStore((s) => s.robotAppearance);
  const patch = useAppStore((s) => s.patchRobotAppearance);
  return (
    <section className="space-y-1.5" data-surface-finish-controls>
      <h3 className="text-[11px] font-semibold text-[#DCE8F5]">{english ? 'Robot appearance' : '战车外观'}</h3>
      <div className="text-[10.5px] text-[#95ABC6]">{english ? 'Plate material' : '战车板材'}</div>
      <NativeSegmentedSelector<RobotPlateFinish>
        height={23}
        value={appearance.plateFinish ?? 'carbon'}
        options={[
          { value: 'carbon', label: english ? 'Carbon' : '3K 碳纤' },
          { value: 'matte', label: english ? 'Black FR-4' : '黑玻纤' },
          { value: 'green', label: english ? 'Green FR-4' : '绿 FR-4' },
          { value: 'amber', label: english ? 'Amber' : '琥珀' },
        ]}
        onChange={(plateFinish) => patch({ plateFinish })}
      />
      <div className="text-[10.5px] text-[#95ABC6]">{english ? 'Machined parts' : '战车 CNC 件'}</div>
      <NativeSegmentedSelector<RobotCncFinish>
        height={23}
        value={appearance.cncFinish ?? 'anodized'}
        options={[
          { value: 'anodized', label: english ? 'Black anodized' : '黑色阳极氧化' },
          { value: 'raw', label: english ? 'Brushed aluminum' : '本色拉丝铝' },
        ]}
        onChange={(cncFinish) => patch({ cncFinish })}
      />
    </section>
  );
}
