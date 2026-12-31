export function InfoDot({ tip }: { tip: string }) {
  return (
    <span
      title={tip}
      className="inline-flex h-[15px] w-[15px] shrink-0 items-center justify-center rounded-full bg-[#323844] text-[10px] font-bold leading-none text-[#B6C0CC] cursor-help"
    >
      i
    </span>
  );
}

const COMBO_CLS =
  'h-[30px] w-full rounded-[3px] border border-[#3B424E] bg-[#242830] px-2 text-[12px] outline-none focus:border-[#42C4DC] cursor-pointer disabled:border-[#313742] disabled:bg-[#1E2229] disabled:opacity-50 disabled:cursor-not-allowed';

export function ComboRow<T extends string>({
  label,
  value,
  options,
  onChange,
  controlWidth = 118,
  valueColor = '#42C4DC',
  disabled,
  tip,
  dataAttr,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<readonly [T, string]>;
  onChange?: (val: T) => void;
  controlWidth?: 110 | 118;
  valueColor?: string;
  disabled?: boolean;
  tip?: string;
  dataAttr?: string;
}) {
  return (
    <div
      className="grid items-center gap-2"
      style={{ gridTemplateColumns: `1fr ${controlWidth}px` }}
      {...(dataAttr ? { [dataAttr]: true } : undefined)}
    >
      <div className="flex items-center gap-[5px] min-w-0">
        <span
          className={`text-[12.8px] truncate ${disabled ? 'text-[#7E8896]' : 'text-[#B4C6DA]'}`}
        >
          {label}
        </span>
        {tip && <InfoDot tip={tip} />}
      </div>
      <select
        aria-label={label}
        disabled={disabled}
        value={value}
        onChange={onChange && ((e) => onChange(e.target.value as T))}
        className={COMBO_CLS}
        style={{ color: valueColor }}
      >
        {options.map(([v, text]) => (
          <option key={v} value={v} className="bg-[#1D2026] text-[#E8EEF5]">
            {text}
          </option>
        ))}
      </select>
    </div>
  );
}

export function OfficialSliderRow({
  label,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
}) {
  return (
    <div className="space-y-[4px]">
      <div className="flex items-center justify-between">
        <span className="text-[12.8px] text-[#B4C6DA]">{label}</span>
        <span className="text-[12.8px] font-semibold font-mono text-[#42C4DC]">{value}</span>
      </div>
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={1}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full h-[4px] accent-[#3BAFE0] cursor-pointer"
      />
    </div>
  );
}
