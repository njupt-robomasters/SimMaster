import React, { useState } from 'react';
import { Check, Copy, Eye, EyeOff, KeyRound, ShieldCheck, X } from 'lucide-react';
import {
  IDENTITY_CODE_PREFIX,
  type IdentityAlgorithm,
  type PlayerIdentityRecord,
} from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { ChamferPanel, SegmentedControl, TacticalButton } from '@/ui/common';

type IdentityTab = 'create' | 'import' | 'profile';

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function sha256HexPrefix(data: Uint8Array, length = 12): Promise<string> {
  const buf = new ArrayBuffer(data.byteLength);
  new Uint8Array(buf).set(data);
  const hash = await crypto.subtle.digest('SHA-256', buf);
  const arr = Array.from(new Uint8Array(hash));
  return arr
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, length);
}

async function fallbackCreateIdentity(displayName: string): Promise<PlayerIdentityRecord> {
  let algorithm: IdentityAlgorithm = 'Ed25519';
  let keyPair: CryptoKeyPair;
  try {
    keyPair = (await crypto.subtle.generateKey(
      { name: 'Ed25519' },
      true,
      ['sign', 'verify']
    )) as CryptoKeyPair;
  } catch {
    algorithm = 'ECDSA-P256';
    keyPair = (await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    )) as CryptoKeyPair;
  }

  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', keyPair.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey));
  const publicKeyB64 = bytesToBase64Url(spki);
  const privateKeyB64 = bytesToBase64Url(pkcs8);
  const publicPlayerId = `sm1_${await sha256HexPrefix(spki, 12)}`;
  const payloadJson = JSON.stringify({
    v: 1,
    alg: algorithm,
    pub: publicKeyB64,
    priv: privateKeyB64,
    name: displayName,
  });
  const identityCode = `${IDENTITY_CODE_PREFIX}${bytesToBase64Url(new TextEncoder().encode(payloadJson))}`;

  return {
    version: 1,
    algorithm,
    publicPlayerId,
    displayName,
    publicKeyB64,
    privateKeyB64,
    identityCode,
    createdAtIso: new Date().toISOString(),
  };
}

async function fallbackImportIdentity(
  code: string,
  displayNameOverride?: string
): Promise<PlayerIdentityRecord> {
  const trimmed = code.trim();
  if (!trimmed.startsWith(IDENTITY_CODE_PREFIX)) {
    throw new Error(`Invalid Identity Code prefix. Expected ${IDENTITY_CODE_PREFIX}`);
  }
  const encoded = trimmed.slice(IDENTITY_CODE_PREFIX.length);
  const decodedJson = new TextDecoder().decode(base64UrlToBytes(encoded));
  const parsed = JSON.parse(decodedJson) as {
    v?: number;
    alg?: IdentityAlgorithm;
    pub?: string;
    priv?: string;
    name?: string;
  };
  if (!parsed.pub || !parsed.priv || !parsed.alg) {
    throw new Error('Identity Code payload is incomplete');
  }
  const spki = base64UrlToBytes(parsed.pub);
  const publicPlayerId = `sm1_${await sha256HexPrefix(spki, 12)}`;
  return {
    version: 1,
    algorithm: parsed.alg,
    publicPlayerId,
    displayName: displayNameOverride?.trim() || parsed.name || publicPlayerId,
    publicKeyB64: parsed.pub,
    privateKeyB64: parsed.priv,
    identityCode: trimmed,
    createdAtIso: new Date().toISOString(),
  };
}

export function IdentityModal() {
  const { t } = useI18n();
  const isOpen = useAppStore((s) => s.openOverlays.identityModal);
  const identity = useAppStore((s) => s.identity);
  const pendingMultiplayerEntry = useAppStore((s) => s.pendingMultiplayerEntry);
  const setIdentity = useAppStore((s) => s.setIdentity);
  const closeOverlay = useAppStore((s) => s.closeOverlay);
  const pushToast = useAppStore((s) => s.pushToast);
  const commands = useAppStore((s) => s.commands);

  const [tab, setTab] = useState<IdentityTab>(() => (identity ? 'profile' : 'create'));
  const [displayName, setDisplayName] = useState(() => identity?.displayName ?? '');
  const [importCode, setImportCode] = useState('');
  const [importName, setImportName] = useState('');
  const [revealCode, setRevealCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<'id' | 'code' | null>(null);

  if (!isOpen) return null;

  const copyText = async (text: string, field: 'id' | 'code') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
      pushToast('success', t('web.common.copied'));
      window.setTimeout(() => setCopiedField(null), 1600);
    } catch {
      pushToast('info', text);
    }
  };

  const handleCreate = async () => {
    const cleanName = displayName.trim() || `Pilot-${Math.floor(1000 + Math.random() * 9000)}`;
    setBusy(true);
    setError(null);
    try {
      const record = commands.createIdentity
        ? await commands.createIdentity(cleanName)
        : await fallbackCreateIdentity(cleanName);
      setIdentity(record);
      setRevealCode(true);
      setTab('profile');
      pushToast('success', t('web.identity.createdToast', record.displayName));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleImport = async () => {
    const clean = importCode.trim();
    if (!clean.startsWith(IDENTITY_CODE_PREFIX)) {
      setError(t('web.identity.invalidCode'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const record = commands.importIdentity
        ? await commands.importIdentity(clean, importName.trim() || undefined)
        : await fallbackImportIdentity(clean, importName.trim() || undefined);
      setIdentity(record);
      setTab('profile');
      pushToast('success', t('web.identity.importedToast', record.displayName));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const activeTab: IdentityTab = tab === 'profile' && !identity ? 'create' : tab;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/75 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
    >
      <ChamferPanel
        accent="sky"
        cutSize={14}
        className="w-full max-w-lg"
        header={
          <>
            <KeyRound className="w-4 h-4 text-sky-400" />
            <span>{t('web.identity.title')}</span>
          </>
        }
        headerRight={
          <button
            type="button"
            onClick={() => closeOverlay('identityModal')}
            className="text-slate-400 hover:text-white cursor-pointer"
            aria-label={t('web.common.close')}
          >
            <X className="w-4 h-4" />
          </button>
        }
        bodyClassName="p-5 space-y-4"
      >
        <p className="text-xs text-slate-400 leading-relaxed">{t('web.identity.subtitle')}</p>

        <SegmentedControl<IdentityTab>
          fullWidth
          value={activeTab}
          options={[
            ...(identity ? [{ value: 'profile' as const, label: t('web.identity.tabProfile') }] : []),
            { value: 'create', label: t('web.identity.tabCreate') },
            { value: 'import', label: t('web.identity.tabImport') },
          ]}
          onChange={(next) => {
            setTab(next);
            setError(null);
          }}
        />

        {error && (
          <div className="px-3 py-2 rounded bg-red-500/15 border border-red-400/40 text-xs text-red-200">
            {error}
          </div>
        )}

        {activeTab === 'create' && (
          <div className="space-y-4">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-slate-300">{t('web.identity.displayName')}</label>
              <input
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder={t('web.identity.displayNamePlaceholder')}
                className="w-full px-3 py-2 rounded bg-slate-950/90 border border-slate-700 text-sm text-slate-100 focus:outline-none focus:border-sky-400"
              />
            </div>

            <div className="flex justify-end gap-2">
              <TacticalButton variant="ghost" size="sm" onClick={() => closeOverlay('identityModal')}>
                {t('web.common.cancel')}
              </TacticalButton>
              <TacticalButton
                variant="primary"
                size="sm"
                loading={busy}
                leftIcon={<ShieldCheck className="w-4 h-4" />}
                onClick={() => void handleCreate()}
              >
                {t('web.identity.generate')}
              </TacticalButton>
            </div>
          </div>
        )}

        {activeTab === 'import' && (
          <div className="space-y-4">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-slate-300">{t('web.identity.codeLabel')}</label>
              <textarea
                rows={4}
                value={importCode}
                onChange={(e) => setImportCode(e.target.value)}
                placeholder={t('web.identity.importPlaceholder')}
                className="w-full px-3 py-2 rounded bg-slate-950/90 border border-slate-700 text-xs font-mono text-slate-100 focus:outline-none focus:border-sky-400 break-all"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-slate-300">{t('web.identity.displayName')}</label>
              <input
                type="text"
                value={importName}
                onChange={(e) => setImportName(e.target.value)}
                placeholder={t('web.identity.displayNamePlaceholder')}
                className="w-full px-3 py-2 rounded bg-slate-950/90 border border-slate-700 text-sm text-slate-100 focus:outline-none focus:border-sky-400"
              />
            </div>
            <div className="flex justify-end gap-2">
              <TacticalButton variant="ghost" size="sm" onClick={() => closeOverlay('identityModal')}>
                {t('web.common.cancel')}
              </TacticalButton>
              <TacticalButton
                variant="primary"
                size="sm"
                loading={busy}
                onClick={() => void handleImport()}
              >
                {t('web.identity.importBtn')}
              </TacticalButton>
            </div>
          </div>
        )}

        {activeTab === 'profile' && identity && (
          <div className="space-y-4">
            <div className="p-3.5 rounded-lg bg-slate-950/80 border border-slate-700/70 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-semibold text-white">
                  <ShieldCheck className="w-4 h-4 text-emerald-400" />
                  <span>{identity.displayName}</span>
                </div>
                <span className="px-2 py-0.5 rounded bg-sky-500/15 border border-sky-400/30 text-[10px] font-mono text-sky-300">
                  {identity.algorithm}
                </span>
              </div>

              <div className="space-y-1">
                <div className="text-[11px] text-slate-400">{t('web.identity.publicIdLabel')}</div>
                <div className="flex items-center gap-2">
                  <code className="flex-1 px-2.5 py-1.5 rounded bg-slate-900 text-xs font-mono text-emerald-300 truncate">
                    {identity.publicPlayerId}
                  </code>
                  <TacticalButton
                    variant="secondary"
                    size="xs"
                    leftIcon={copiedField === 'id' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                    onClick={() => void copyText(identity.publicPlayerId, 'id')}
                  >
                    {t('web.common.copy')}
                  </TacticalButton>
                </div>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px] text-slate-400">
                  <span>{t('web.identity.codeLabel')}</span>
                  <button
                    type="button"
                    onClick={() => setRevealCode((v) => !v)}
                    className="inline-flex items-center gap-1 text-sky-300 hover:text-sky-200 cursor-pointer"
                  >
                    {revealCode ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                    {revealCode ? t('web.identity.hideCode') : t('web.identity.revealCode')}
                  </button>
                </div>
                <div className="flex items-center gap-2">
                  <code className="flex-1 px-2.5 py-1.5 rounded bg-slate-900 text-xs font-mono text-amber-300 break-all max-h-20 overflow-y-auto">
                    {revealCode ? identity.identityCode : 'SMID-1-••••••••••••••••••••••••••••'}
                  </code>
                  <TacticalButton
                    variant="secondary"
                    size="xs"
                    leftIcon={copiedField === 'code' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                    onClick={() => void copyText(identity.identityCode, 'code')}
                  >
                    {t('web.common.copy')}
                  </TacticalButton>
                </div>
              </div>
            </div>

            <p className="text-[11px] text-amber-200/80 bg-amber-500/10 border border-amber-400/25 rounded px-3 py-2">
              {t('web.identity.backupHint')}
            </p>

            <div className="flex justify-end gap-2">
              <TacticalButton variant="primary" size="sm" onClick={() => closeOverlay('identityModal')}>
                {pendingMultiplayerEntry ? t('web.identity.continueToLobby') : t('web.common.close')}
              </TacticalButton>
            </div>
          </div>
        )}
      </ChamferPanel>
    </div>
  );
}
