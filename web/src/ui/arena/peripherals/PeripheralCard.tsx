import type { FocusEvent, InputHTMLAttributes, ReactNode } from 'react';
import type { SensorsBridgeStatus } from '@/contracts';
import { useI18n } from '@/i18n';
import { TacticalToggleSwitch } from '../arenaTheme';
import type { SensorToggle } from './useSensorToggles';
import type { SensorDraft, useAdvancedSettings } from './useSensorDraft';

const INPUT_CLASS =
  'w-full min-w-0 h-[24px] px-2 rounded-[3px] bg-[#142338] border border-[#385371] text-[11px] text-[#DCE8F5] placeholder:text-[#6E86A3] focus:outline-none focus:border-[#00D4FF] disabled:opacity-50 disabled:cursor-not-allowed';

const READONLY_INPUT_CLASS =
  'w-full min-w-0 h-[24px] px-2 rounded-[3px] bg-[#101B29] border border-[#26384E] text-[11px] font-mono text-[#9BB4CE] focus:outline-none cursor-default';

export const SELECT_CLASS =
  'w-full min-w-0 h-[24px] px-1.5 rounded-[3px] bg-[#142338] border border-[#385371] text-[11px] text-[#DCE8F5] focus:outline-none focus:border-[#00D4FF] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed';

export const COPY_CHIP_CLASS =
  'h-[20px] px-1.5 inline-flex items-center rounded-[3px] bg-[#16273B] border border-[#2C4766] hover:bg-[#1E3650] hover:border-[#4E83B5] text-[10.5px] font-mono text-[#9ED7F5] hover:text-[#D8F2FF] cursor-pointer truncate max-w-full transition-colors';

const ADV_TOGGLE_CLASS =
  'inline-flex items-center py-0.5 text-[10.5px] text-[#8CBCE0] hover:text-[#BEE7FF] cursor-pointer transition-colors';

const CARD_CLASS =
  'bg-[#070C15]/85 border border-[#2C425E] rounded-[4px] px-2.5 py-2 space-y-2';

const ADV_PANEL_CLASS =
  'bg-[#050910]/70 border border-[#24374F] rounded-[3px] p-2 space-y-1.5';

export interface SensorCardProps {
  sensorsStatus: SensorsBridgeStatus;
  toggle: SensorToggle;
  handleCopy: (value: string) => Promise<void>;
}

export function PendingBadge({ toggle }: { toggle: SensorToggle }) {
  const { t } = useI18n();
  const { sensor, pending: action } = toggle;
  return (
    <span
      className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[#F4C461] whitespace-nowrap"
      data-sensor-pending-badge={sensor}
      data-sensor-pending-action={action}
    >
      <span className="w-1.5 h-1.5 rounded-full bg-[#F4C461] animate-pulse shrink-0" />
      <span>{action === 'mounting' ? t('web.sensors.mounting') : t('web.sensors.unmounting')}</span>
    </span>
  );
}

export function PeripheralCard({ title, toggle, children, footer }: {
  footer?: ReactNode;
  title: string;
  toggle: SensorToggle;
  children: ReactNode;
}) {
  const { sensor, checked, pending, disabled, unlocked, onChange } = toggle;
  return (
    <div className={CARD_CLASS} data-sensor-card={sensor === 'mid360' ? 'lidar' : sensor}>
      <TacticalToggleSwitch compact title={title} checked={checked} disabled={disabled} onChange={onChange} />
      {pending === 'unmounting' && (
        <div className="min-h-[20px] flex items-center" data-sensor-pending-row={sensor}>
          <PendingBadge toggle={toggle} />
        </div>
      )}
      {unlocked && (
        <fieldset disabled={disabled} className="min-w-0 space-y-2">
          {children}
        </fieldset>
      )}
      {footer}
    </div>
  );
}

export function AdvancedPanel({ sensor, state, portKey, children }: {
  portKey?: string;
  sensor: 'serial' | 'camera' | 'lidar';
  state: ReturnType<typeof useAdvancedSettings>;
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div>
      <button
        type="button"
        onClick={state.toggle}
        className={ADV_TOGGLE_CLASS}
        {...{ [`data-${sensor}-advanced-toggle`]: portKey ?? true }}
      >
        {state.open ? `${t('web.sensors.advancedSettings')} ▴` : `${t('web.sensors.advancedSettings')} ▾`}
      </button>
      {state.open && (
        <div className={`mt-1 ${ADV_PANEL_CLASS}`} {...{ [`data-${sensor}-advanced-panel`]: portKey ?? true }}>
          {children}
        </div>
      )}
    </div>
  );
}

interface DraftInputProps extends Pick<InputHTMLAttributes<HTMLInputElement>, 'inputMode' | 'placeholder' | 'aria-label'> {
  draft: SensorDraft;
  commit: (event?: FocusEvent<HTMLInputElement>) => void;
}

export function DraftInput({ draft, commit, ...props }: DraftInputProps) {
  return (
    <input
      type="text"
      {...props}
      value={draft.value}
      onChange={(e) => draft.setValue(e.target.value)}
      onBlur={(e) => commit(e)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commit();
        }
      }}
      className={INPUT_CLASS}
    />
  );
}

type FieldProps = { label: string } & (DraftInputProps | { readOnlyValue: string });

export function AdvancedField({ label, ...props }: FieldProps) {
  return (
    <div className="grid grid-cols-[96px_1fr] items-center gap-1.5">
      <span className="text-[10.5px] text-[#B4C6DA]">{label}</span>
      {'readOnlyValue' in props
        ? <input type="text" readOnly aria-label={label} value={props.readOnlyValue} className={READONLY_INPUT_CLASS} />
        : <DraftInput aria-label={label} {...props} />}
    </div>
  );
}

export function MountError({ sensor, message, command, handleCopy }: {
  sensor: 'serial' | 'camera';
  message: string;
  command: string;
  handleCopy: SensorCardProps['handleCopy'];
}) {
  const { t } = useI18n();
  return (
    <div className="space-y-1" {...{ [`data-${sensor}-error-row`]: true }}>
      <div className="text-[10.5px] text-[#F4C461] leading-snug break-words">{message}</div>
      <button
        type="button"
        onClick={() => void handleCopy(command)}
        className="h-[23px] px-2.5 rounded-[3px] bg-[#142338] border border-[#385371] text-[10.5px] text-[#7CE6FC] hover:bg-[#1B2F4B] hover:border-[#4E83B5] cursor-pointer transition-colors"
        {...{ [`data-copy-${sensor}-mount-btn`]: true }}
      >
        {t('web.sensors.copyMountCommand')}
      </button>
    </div>
  );
}
