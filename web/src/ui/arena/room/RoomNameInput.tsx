import { ROOM_NAME_MAX_LENGTH, resolveRoomName } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { useDefaultNickname } from '@/ui/common/identityActions';

interface RoomNameInputProps {
  value: string;
  onChange: (draft: string) => void;
  onBlur?: (draft: string) => void;
  onSubmit?: () => void;
  disabled?: boolean;
  className: string;
}

/** Room names are limited by code points. Native maxLength would count emoji as two units. */
export function RoomNameInput({ value, onChange, onBlur, onSubmit, disabled, className }: RoomNameInputProps) {
  const { t, language } = useI18n();
  const defaultNickname = useDefaultNickname();
  const nickname = useAppStore((s) => s.identity?.displayName.trim()) || defaultNickname;
  return (
    <input
      data-room-name-input
      type="text"
      aria-label={t('createRoom.RoomName')}
      autoComplete="off"
      spellCheck={false}
      disabled={disabled}
      value={value}
      placeholder={resolveRoomName('', nickname, language)}
      onChange={(event) => onChange(Array.from(event.target.value).slice(0, ROOM_NAME_MAX_LENGTH).join(''))}
      onBlur={() => onBlur?.(value)}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' || event.nativeEvent.isComposing || !onSubmit) return;
        event.preventDefault();
        onSubmit();
      }}
      className={className + ' placeholder:text-[#6B829E]'}
    />
  );
}
