import { useState } from 'react';
import { AlertTriangle, Eye, EyeOff } from 'lucide-react';
import { preferredRoomName, rememberRoomName, savedRoomName } from '@/app/roomNamePreferences';
import { useAppStore } from '@/store';
import { useI18n } from '@/i18n';
import { normalizeRoomName, type RoomDirectoryEntry } from '@/contracts';
import { RoomNameInput } from './RoomNameInput';
import { TacticalToggleSwitch } from '../arenaTheme';

export interface RoomMultiplayerSectionProps {
  currentRoom: RoomDirectoryEntry | null;
  canControlSession: boolean;
  enablingMultiplayer: boolean;
  allowJoin: boolean;
  publicVisible: boolean;
  otherOnlineCount: number;
  confirmLeaveSolo: boolean;
  onToggleMultiplayer: (nextEnabled: boolean, roomName?: string) => void;
  onRenameRoom: (name: string) => boolean;
  onConfirmLeaveSolo: () => void;
  onCancelLeaveSolo: () => void;
  onSavePassword: (password: string) => Promise<boolean | 'unconfirmed'>;
  onUpdateRoomAccess: (patch: { allowJoin?: boolean; publicVisible?: boolean }) => void;
}

/**
 * Full-enclosed (`全包裹`) in-arena Multiplayer Room card mounted at the top of `房间设置`.
 * Lets solo players enable multiplayer seamlessly in-place, and lets hosts manage room access or return to solo.
 */
export function RoomMultiplayerSection({
  currentRoom,
  canControlSession,
  enablingMultiplayer,
  allowJoin,
  publicVisible,
  otherOnlineCount,
  confirmLeaveSolo,
  onToggleMultiplayer,
  onRenameRoom,
  onConfirmLeaveSolo,
  onCancelLeaveSolo,
  onSavePassword,
  onUpdateRoomAccess,
}: RoomMultiplayerSectionProps) {
  const [soloName, setSoloName] = useState(() => savedRoomName());
  const isMultiplayer = Boolean(currentRoom);
  const { t } = useI18n();

  return (
    <div
      className="p-2.5 rounded-md border border-[#2C415C] bg-[#0B1422]/90 space-y-1.5 text-xs"
      data-room-multiplayer-section
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11.5px] font-semibold text-[#EEF4FC]">{t('web.room.multiplayer')}</span>
        <span
          className={`px-1.5 py-[1px] rounded-[4px] border text-[9.8px] font-semibold ${
            isMultiplayer
              ? 'border-[#2ECC71]/60 bg-[#2ECC71]/16 text-[#6EE7A8]'
              : 'border-[#334B69] bg-[#101C2D]/85 text-[#9EB5CE]'
          }`}
        >
          {t(isMultiplayer ? 'web.room.online' : 'web.room.solo')}
        </span>
      </div>

      <div className="space-y-1">
        <div
          className="px-2 py-0.5 rounded-[5px] border border-[#1E3148] bg-[#0F1B2C]/75"
          data-enable-multiplayer-row
        >
          <TacticalToggleSwitch
            title={t('web.room.enableMultiplayer')}
            compact
            showDivider={false}
            checked={isMultiplayer}
            disabled={isMultiplayer ? !canControlSession : enablingMultiplayer}
            onChange={(checked) => onToggleMultiplayer(checked, checked ? rememberRoomName(soloName) : undefined)}
          />
        </div>

        {canControlSession ? (
          <RoomNameEditor
            key={currentRoom ? `${currentRoom.roomCode}:${currentRoom.roomName}` : 'solo'}
            currentRoom={currentRoom}
            soloName={soloName}
            onSoloNameChange={setSoloName}
            disabled={enablingMultiplayer}
            onRename={onRenameRoom}
          />
        ) : currentRoom && (
          <div className="flex items-center gap-2 px-2 py-1 text-[11.5px] text-[#C2D4E8]">
            <span className="shrink-0">{t('createRoom.RoomName')}</span>
            <span data-room-name-value title={currentRoom.roomName} className="truncate">{currentRoom.roomName}</span>
          </div>
        )}

        {isMultiplayer && confirmLeaveSolo && (
          <div
            className="p-2 rounded-md border border-[#F4A261]/70 bg-[#3B2613]/90 space-y-1.5"
            data-confirm-solo-banner
          >
            <div className="flex items-center gap-1.5 text-[10.5px] font-semibold text-[#FFE0B5]">
              <AlertTriangle className="w-3.5 h-3.5 text-[#F4A261] shrink-0" />
              <span>{t('web.room.confirmSolo', otherOnlineCount)}</span>
            </div>
            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={onCancelLeaveSolo}
                className="px-2 py-1 rounded-[4px] border border-[#355478] bg-[#101C2D] text-[10.2px] font-semibold text-[#C8DAEE] hover:text-white cursor-pointer"
              >
                {t('joinMatch.Cancel')}
              </button>
              <button
                type="button"
                onClick={onConfirmLeaveSolo}
                data-confirm-solo-btn
                className="px-2 py-1 rounded-[4px] border border-[#C93844] bg-[#36151D] text-[10.2px] font-semibold text-[#FFB2B9] hover:brightness-115 cursor-pointer"
              >
                {t('web.room.returnToSolo')}
              </button>
            </div>
          </div>
        )}

        {isMultiplayer && (
          <>
            <div className="px-2 py-0.5 rounded-[5px] border border-[#1E3148] bg-[#0F1B2C]/75">
              <TacticalToggleSwitch
                title={t('web.room.publicVisible')}
                compact
                showDivider={false}
                checked={publicVisible}
                disabled={!canControlSession || !allowJoin}
                onChange={(checked) => onUpdateRoomAccess({ publicVisible: checked })}
              />
            </div>
            <div className="px-2 py-0.5 rounded-[5px] border border-[#1E3148] bg-[#0F1B2C]/75">
              <TacticalToggleSwitch
                title={t('web.room.allowJoin')}
                compact
                showDivider={false}
                checked={allowJoin}
                disabled={!canControlSession}
                onChange={(checked) => onUpdateRoomAccess({ allowJoin: checked })}
              />
            </div>
            {canControlSession && currentRoom && (
              <RoomPasswordEditor key={currentRoom.roomCode} locked={currentRoom.hasPassword} onSave={onSavePassword} />
            )}
          </>
        )}
      </div>
    </div>
  );
}

function RoomNameEditor({
  currentRoom, soloName, onSoloNameChange, disabled, onRename,
}: {
  currentRoom: RoomDirectoryEntry | null;
  soloName: string;
  onSoloNameChange: (name: string) => void;
  disabled: boolean;
  onRename: (name: string) => boolean;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(currentRoom?.roomName ?? '');
  const nickname = useAppStore((s) => s.identity?.displayName);
  const [failed, setFailed] = useState(false);
  const normalized = normalizeRoomName(draft);
  const changed = currentRoom && normalized !== currentRoom.roomName;
  const save = () => {
    if (!currentRoom || !changed || disabled) return;
    if (!onRename(nickname ? preferredRoomName(nickname, normalized) : normalized)) {
      setFailed(true);
      return;
    }
    setFailed(false);
    // A changed title remounts this editor. A no-op (e.g. clearing an automatic name) does not.
    setDraft(currentRoom.roomName);
    onSoloNameChange(rememberRoomName(normalized));
  };

  return (
    <div className="px-2 py-1 rounded-[5px] border border-[#1E3148] bg-[#0F1B2C]/75">
      <div className="flex items-center gap-1.5 text-[11.5px] text-[#C2D4E8]">
        <span className="shrink-0">{t('createRoom.RoomName')}</span>
        <RoomNameInput
          value={currentRoom ? draft : soloName}
          disabled={disabled}
          onChange={(value) => {
            setFailed(false);
            if (currentRoom) setDraft(value);
            else onSoloNameChange(value);
          }}
          onBlur={currentRoom ? undefined : rememberRoomName}
          onSubmit={currentRoom ? save : undefined}
          className="flex-1 min-w-0 rounded-[4px] border border-[#355478] bg-[#0B1422] py-1 px-2 text-[#EEF4FC] outline-none focus:border-[#7CE6FC]"
        />
        {currentRoom && (
          <button type="button" data-room-name-save aria-label={t('web.room.saveName')} disabled={disabled || !changed} onClick={save}
            className="shrink-0 rounded-[4px] border px-2 py-1 cursor-pointer text-[#7CE6FC] bg-[#173550] border-[#3A719A] hover:brightness-125 disabled:opacity-45 disabled:cursor-default">
            {t('joinMatch.Save')}
          </button>
        )}
      </div>
      {failed && <div role="alert" className="mt-1 text-[#FFB2B9]">{t('app.SaveFailed')}</div>}
    </div>
  );
}

function RoomPasswordEditor({ locked, onSave }: { locked: boolean; onSave: (value: string) => Promise<boolean | 'unconfirmed'> }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState('');
  const [visible, setVisible] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<'app.SaveFailed' | 'web.room.passwordUnconfirmed'>();
  const save = async (value: string) => {
    if (saving) return;
    setSaving(true);
    setNotice(undefined);
    try {
      const result = await onSave(value);
      if (result) {
        if (result === 'unconfirmed') setNotice('web.room.passwordUnconfirmed');
        setDraft('');
        setVisible(false);
      } else setNotice('app.SaveFailed');
    } catch {
      setNotice('app.SaveFailed');
    } finally {
      setSaving(false);
    }
  };
  const buttonStyle = 'shrink-0 rounded-[4px] border px-2 py-1 cursor-pointer hover:brightness-125 disabled:opacity-45 disabled:cursor-default';
  const toggle = t(visible ? 'playerSettingsPanel.Hide' : 'playerSettingsPanel.Show');
  return (
    <div className="px-2 py-1 rounded-[5px] border border-[#1E3148] bg-[#0F1B2C]/75">
      <div data-room-password-editor className="flex items-center gap-1.5 text-[11.5px] text-[#C2D4E8]">
        <span className="shrink-0">{t('web.lobby.roomPassword')}</span>
        <div className="relative flex-1 min-w-0">
          <input
            data-room-password-input aria-label={t('web.lobby.roomPassword')} autoComplete="new-password"
            type={visible ? 'text' : 'password'} spellCheck={false} maxLength={128} disabled={saving}
            placeholder={locked ? '••••••••' : ''} value={draft}
            onChange={e => { setDraft(e.target.value); setNotice(undefined); }}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && draft.trim()) void save(draft.trim());
            }}
            className="w-full rounded-[4px] border border-[#355478] bg-[#0B1422] py-1 pl-2 pr-7 text-[#EEF4FC] outline-none focus:border-[#7CE6FC]"
          />
          <button type="button" data-room-password-toggle aria-label={toggle} title={toggle} aria-pressed={visible}
            className="absolute inset-y-0 right-0 w-7 flex items-center justify-center cursor-pointer hover:text-white"
            onClick={() => setVisible(v => !v)}>
            {visible ? <EyeOff size={14} /> : <Eye size={14} />}
          </button>
        </div>
        <button type="button" data-room-password-save disabled={saving || !draft.trim()}
          onClick={() => void save(draft.trim())}
          className={`${buttonStyle} text-[#7CE6FC] bg-[#173550] border-[#3A719A]`}>
          {t('joinMatch.Save')}
        </button>
        {locked && (
          <button type="button" data-room-password-clear disabled={saving} onClick={() => void save('')}
            className={`${buttonStyle} bg-[#101C2D] border-[#355478]`}>
            {t('playerSettingsPanel.Clear')}
          </button>
        )}
      </div>
      {notice && <div role="alert" className="mt-1 text-[#FFB2B9]">{t(notice)}</div>}
    </div>
  );
}
