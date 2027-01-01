import { useI18n } from '@/i18n';
import type { usePlayerSeats, useSeatLogin } from './usePlayerSeats';

export function SeatLoginCard({ seats, login, handheld }: {
  handheld?: boolean;
  seats: ReturnType<typeof usePlayerSeats>;
  login: ReturnType<typeof useSeatLogin>;
}) {
  const { language } = useI18n();
  const en = handheld && language === 'en-US';
  const { roster: { loggedIn }, options, selected, select, showSentryHint } = seats;
  const { loginBusy, handleLoginLogoutClick, conflictMsg, clearConflict } = login;
  return (
    <div className="rounded-[4px] border border-[#363D48] bg-[#191C22]/75 p-[18px] flex flex-col gap-[14px]">
      <h3 className="text-[14.5px] font-bold text-[#EFF4F8]">{en ? 'Robot seat' : '登录'}</h3>

      <select
        aria-label={en ? 'Select robot seat' : '选择战车席位'}
        data-login-seat-select
        value={String(selected.id)}
        onChange={(e) => {
          clearConflict();
          select(Number(e.target.value));
        }}
        className="h-[38px] w-full rounded-[3px] border border-[#404754] bg-[#262A32] px-[12px] text-[13px] text-[#F0F4F8] outline-none focus:border-[#3CA8BC] cursor-pointer"
      >
        {options.map(({ id, label, disabled }) => (
          <option key={id} value={String(id)} disabled={disabled} className="bg-[#1D2026] text-[#F0F4F8]">
            {label}
          </option>
        ))}
      </select>

      {showSentryHint && (
        <div
          data-sentry-disabled-hint
          className="text-[11px] leading-snug text-[#8F99A6]"
        >
          {en ? 'Manual sentry control is disabled in this room' : '房间已关闭手动操作哨兵'}
        </div>
      )}

      <button
        type="button"
        data-login-logout-btn
        disabled={loginBusy || Boolean(selected.conflict)}
        onClick={handleLoginLogoutClick}
        className="h-[38px] w-full rounded-[3px] border-[1.2px] border-[#3CA8BC] bg-[#233E4A]/40 hover:bg-[#233E4A]/70 text-[13.5px] font-semibold text-[#EBF7FA] transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
      >
        {en ? (loginBusy ? 'Working…' : selected.current ? 'Log out' : 'Log in')
          : (loginBusy ? '处理中…' : selected.current ? '登出' : '登录')}
      </button>

      <div className="flex justify-center">
        <div
          data-login-status-badge
          className="inline-flex items-center gap-[7px] rounded-[4px] border border-[#363C46] bg-[#242830] px-[14px] py-[6px]"
        >
          {loggedIn ? (
            <svg
              width="14"
              height="14"
              viewBox="0 0 14 14"
              className="shrink-0"
              aria-hidden="true"
              data-login-check-icon
            >
              <circle cx="7" cy="7" r="6.25" fill="#8AE59D" />
              <path
                d="M4.1 7.1 L6.1 9.1 L10.0 5.1"
                fill="none"
                stroke="#192028"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          ) : (
            <span
              className="h-[8px] w-[8px] rounded-full"
              style={{ backgroundColor: '#6C7A8A' }}
            />
          )}
          <span className="text-[12px] text-[#B5C0CC]">
            {en ? (loggedIn ? 'Logged in' : 'Spectating') : (loggedIn ? '已登录' : '未登录（观战席）')}
          </span>
        </div>
      </div>

      {conflictMsg && (
        <div
          data-login-conflict-banner
          className="rounded-[4px] border border-[#E63946]/55 bg-[#D93B43]/20 px-[10px] py-[7px] text-[11.5px] font-semibold text-[#FF9BA4]"
        >
          {conflictMsg}
        </div>
      )}
    </div>
  );
}
