import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Fingerprint } from 'lucide-react';
import { getPlatformSystemUsername } from '@/app/PlatformShellAdapter';
import { useI18n } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { identityService } from '@/identity';
import { useAppStore, type AppStoreState } from '@/store';
import { TacticalButton } from '@/ui/common';
import type { LobbyRoomBrowserViewProps } from '../LobbyRoomBrowserView';

type Identity = NonNullable<AppStoreState['identity']>;

function saveLocalName(identity: Identity, name: string) {
  const updated = identityService.updateDisplayName(name);
  useAppStore.getState().setIdentity(updated ?? { ...identity, displayName: name });
}

async function renamePlayer(identity: Identity, name: string) {
  const { commands } = useAppStore.getState();
  if (commands.renameIdentity) {
    await commands.renameIdentity(name);
  } else if ('updateDisplayName' in commands && typeof commands.updateDisplayName === 'function') {
    await commands.updateDisplayName(name);
  } else {
    saveLocalName(identity, name);
  }

  const latest = useAppStore.getState().identity;
  if (latest && latest.displayName !== name) saveLocalName(latest, name);
}

function useNickname(isEn: boolean) {
  const identity = useAppStore((s) => s.identity);
  const localEngineConnected = useAppStore((s) => s.capabilities.localEngineConnected);
  const desktopSystemUsername = useAppStore((s) => s.desktopSystemUsername);
  const commands = useAppStore((s) => s.commands);
  const setIdentity = useAppStore((s) => s.setIdentity);
  const pushToast = useAppStore((s) => s.pushToast);
  const platformUsername = getPlatformSystemUsername(
    localEngineConnected ? desktopSystemUsername : null,
  );

  const hasEditedNicknameRef = useRef(false);
  const [nicknameDraft, setNicknameDraft] = useState(
    () => identity?.displayName ?? platformUsername ?? '',
  );
  const [savingNickname, setSavingNickname] = useState(false);

  // A late engine connection can suggest a name until the user starts typing.
  useEffect(() => {
    if (identity) {
      hasEditedNicknameRef.current = false;
      setNicknameDraft(identity.displayName);
    } else if (!hasEditedNicknameRef.current) {
      setNicknameDraft(platformUsername ?? '');
    }
  }, [identity, platformUsername]);

  function editNickname(value: string) {
    hasEditedNicknameRef.current = true;
    setNicknameDraft(value);
  }

  const handleSaveNickname = async () => {
    const nextName = nicknameDraft.trim().slice(0, 32);
    if (!nextName || savingNickname) return;

    setSavingNickname(true);
    try {
      const currentIdentity = useAppStore.getState().identity;
      if (currentIdentity) {
        await renamePlayer(currentIdentity, nextName);
        hasEditedNicknameRef.current = false;
        pushToast('success', isEn ? `Nickname updated: ${nextName}` : `已更新昵称：${nextName}`);
      } else {
        const created = commands.createIdentity
          ? await commands.createIdentity(nextName)
          : await identityService.createIdentity(nextName);
        if (created && useAppStore.getState().identity?.publicPlayerId !== created.publicPlayerId) {
          setIdentity(created);
        }
        hasEditedNicknameRef.current = false;
        pushToast(
          'success',
          isEn
            ? `Identity created: ${created.displayName}`
            : `已创建身份并保存昵称：${created.displayName}`,
        );
      }
    } catch (err) {
      pushToast('warning', localizeRuntimeError(err, '更新昵称失败，请稍后重试'));
    } finally {
      setSavingNickname(false);
    }
  };

  return { identity, nicknameDraft, editNickname, savingNickname, handleSaveNickname };
}

export function LobbyIdentityBar({ copiedKey, onCopyText }: Pick<LobbyRoomBrowserViewProps, 'copiedKey' | 'onCopyText'>) {
  const { t, language } = useI18n();
  const isEn = language === 'en-US';
  const { identity, nicknameDraft, editNickname, savingNickname, handleSaveNickname } = useNickname(isEn);
  return (
    <div
      data-lobby-identity-bar
      className="flex flex-wrap items-center gap-2 px-3 py-1.5 rounded-[3px] bg-[#0B121F]/90 border border-[#334964] shrink-0"
    >
      <Fingerprint className="w-3.5 h-3.5 text-[#00B4D8] shrink-0" />
      <label
        htmlFor="lobby-nickname-input"
        className="text-[11.5px] leading-none font-semibold text-[#9BB0C9] shrink-0"
      >
        {isEn ? 'My Nickname' : '我的昵称'}
      </label>
      <input
        id="lobby-nickname-input"
        type="text"
        maxLength={32}
        data-lobby-nickname-input
        value={nicknameDraft}
        onChange={(e) => editNickname(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            void handleSaveNickname();
          }
        }}
        placeholder={t('web.identity.displayNamePlaceholder')}
        className="w-[152px] sm:w-[176px] h-[28px] px-2.5 rounded-[2px] bg-[#070C15] border border-[#2D4561] text-[12px] text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
      />
      <TacticalButton
        variant="primary"
        size="xs"
        loading={savingNickname}
        disabled={!nicknameDraft.trim() || savingNickname}
        className="h-[28px] py-0 leading-none"
        data-lobby-nickname-save-btn
        onClick={() => void handleSaveNickname()}
      >
        {isEn ? 'Save' : '保存'}
      </TacticalButton>

      {identity ? (
        <div className="inline-flex items-center h-[28px] pl-2 ml-0.5 border-l border-[#253B55]">
          <div
            data-lobby-player-uid-pill
            className="inline-flex items-center h-[28px] gap-1.5 px-2.5 rounded-[2px] bg-[#00B4D8]/12 border border-[#00B4D8]/40"
          >
            <span className="inline-flex items-baseline gap-1.5 leading-none">
              <span
                data-lobby-player-uid-label
                className="sm-mono text-[11px] leading-none font-semibold tracking-wider text-[#8FB5D4] select-none"
              >
                UID
              </span>
              <span
                className="sm-mono text-[11px] leading-none font-semibold tracking-[0.06em] text-[#7CE6FC]"
                data-lobby-player-uid
              >
                {identity.publicPlayerId}
              </span>
            </span>
            <button
              type="button"
              onClick={() => onCopyText(identity.publicPlayerId, 'playerId')}
              className="inline-flex items-center justify-center w-4 h-4 rounded-[2px] text-[#8FB5D4] hover:text-[#7CE6FC] transition-colors cursor-pointer shrink-0"
              title={isEn ? 'Copy Public UID' : '复制选手 UID'}
            >
              {copiedKey === 'playerId' ? (
                <Check className="w-3 h-3 text-[#36D97C]" />
              ) : (
                <Copy className="w-3 h-3" />
              )}
            </button>
          </div>
        </div>
      ) : (
        <span
          className="inline-flex items-center h-[28px] text-[10.5px] leading-none text-[#7D95B2] pl-2 border-l border-[#253B55]"
          data-lobby-identity-lazy-hint
        >
          {isEn ? 'Not created · Save to create' : '未建档 · 保存即建档'}
        </span>
      )}
    </div>
  );
}
