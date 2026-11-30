import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AvatarEditor, type AvatarPreviewProps as EditorPreviewProps } from 'aa-avatar-editor';
import { AvatarPreview } from 'aa-avatar-host';
import type { AvatarSelection } from 'aa-avatar-contracts';
import { Button } from '@/component-library';
import {
  AvatarProfileConflictError,
  commitAvatarProfile,
  type MemberProfileV1Response,
} from '@/infrastructure/account/api';
import { openProfileAvatar, type ProfileAvatarHost } from '@/infrastructure/account/avatarHostService';
import { saveInstalledAvatar } from '@/infrastructure/account/avatarProfileTransaction';
import './AvatarProfileEditor.scss';

export interface AvatarProfileEditorProps {
  profile: MemberProfileV1Response;
  onUpdated: () => void | Promise<void>;
}

export function AvatarProfileEditor({ profile, onUpdated }: AvatarProfileEditorProps) {
  const { t } = useTranslation('settings/account');
  const [host, setHost] = useState<ProfileAvatarHost>();
  const [selection, setSelection] = useState<AvatarSelection>();
  const [status, setStatus] = useState<'loading' | 'ready' | 'saving' | 'saved' | 'error'>('loading');
  const [error, setError] = useState('');
  const saving = useRef(false);
  const saveController = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    setStatus('loading');
    setError('');
    setHost(undefined);
    setSelection(undefined);
    void openProfileAvatar(profile, controller.signal).then(opened => {
      if (controller.signal.aborted) return;
      setHost(opened);
      setSelection(opened.selection);
      setStatus('ready');
    }).catch(reason => {
      if (controller.signal.aborted) return;
      setStatus('error');
      setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => {
      controller.abort();
      saveController.current?.abort();
    };
  }, [profile]);

  const handlePreviewError = useCallback((reason: unknown) => {
    setStatus('error');
    setError(reason instanceof Error ? reason.message : String(reason));
  }, []);

  const renderPreview = useCallback((props: EditorPreviewProps) => (
    <AvatarPreview
      {...props}
      source={host!.source}
      width={448}
      height={448}
      scale={1}
      zoom={1.75}
      antialias
      textureScaleMode="linear"
      onError={handlePreviewError}
    />
  ), [host, handlePreviewError]);

  const save = async (next: AvatarSelection) => {
    if (!host || saving.current) return;
    saving.current = true;
    const controller = new AbortController();
    saveController.current = controller;
    setStatus('saving');
    setError('');
    try {
      await saveInstalledAvatar(host.source, next, {
        graph: host.graph,
        expectedAvatarRevision: profile.avatarRevision,
        commit: commitAvatarProfile,
        signal: controller.signal,
      });
      setSelection(next);
      setStatus('saved');
      await onUpdated();
    } catch (reason) {
      if (controller.signal.aborted) return;
      setStatus('error');
      setError(reason instanceof AvatarProfileConflictError
        ? t('profileEdit.avatarConflict', { defaultValue: 'Profile changed elsewhere. Refresh before saving again.' })
        : reason instanceof Error ? reason.message : String(reason));
    } finally {
      saveController.current = undefined;
      saving.current = false;
    }
  };

  return (
    <div className="ai00-x-avatar-profile-editor" data-status={status}>
      {status === 'loading' && (
        <p className="ai00-x-avatar-profile-editor__status" role="status">
          {t('profileEdit.avatarLoading', { defaultValue: 'Loading installed avatar content…' })}
        </p>
      )}
      {status === 'error' && (
        <div className="ai00-x-avatar-profile-editor__error" role="alert">
          <p>{t('profileEdit.avatarUnavailable', { defaultValue: 'Avatar editing is unavailable.' })}</p>
          {error && <p className="ai00-x-avatar-profile-editor__detail">{error}</p>}
          <Button size="small" onClick={() => void onUpdated()}>
            {t('profileEdit.refresh', { defaultValue: 'Refresh' })}
          </Button>
        </div>
      )}
      {host && selection && (
        <AvatarEditor
          value={selection}
          catalog={host.catalog}
          onChange={setSelection}
          onSave={save}
          renderPreview={renderPreview}
          showActions={false}
          hiddenGroups={['outfit', 'accessory']}
          compact
        />
      )}
      {status === 'saving' && <p role="status">{t('profileEdit.avatarSaving', { defaultValue: 'Saving avatar…' })}</p>}
      {status === 'saved' && <p role="status">{t('profileEdit.avatarSaved', { defaultValue: 'Avatar saved.' })}</p>}
    </div>
  );
}
