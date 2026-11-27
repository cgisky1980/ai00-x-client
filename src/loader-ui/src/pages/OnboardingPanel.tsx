import { Check, Loader2, TriangleAlert } from 'lucide-react';
import { AvatarProfileSetup } from '@/components/AvatarProfileSetup';
import type { MemberProfileV1Response } from '@/lib/api';
import { useI18n } from '@/lib/i18n';

export interface ProgressInfo {
  status: string;
  progress: number;
  initialized: boolean;
  failed: boolean;
}

export interface OnboardingPanelProps {
  profile?: MemberProfileV1Response;
  profileLoaded: boolean;
  profileError: string;
  onRetryProfile: () => void;
  onUpdated: () => void | Promise<void>;
  /** Server-confirmed configured state; never inferred from local avatar data. */
  editMode: boolean;
  progressInfo: ProgressInfo;
  canEnter: boolean;
  entering: boolean;
  onEnter: () => void;
}

export function OnboardingPanel({
  profile,
  profileLoaded,
  profileError,
  onRetryProfile,
  onUpdated,
  editMode,
  progressInfo,
  canEnter,
  entering,
  onEnter,
}: OnboardingPanelProps) {
  const { t } = useI18n();

  return (
    <div
      className="flex h-full min-h-0 w-full flex-col"
      style={{ background: 'var(--color-bg-card)', color: 'var(--color-text-primary)' }}
    >
      <div className="shrink-0 px-4 pt-3">
        <ProgressInfoBlock info={progressInfo} />
      </div>

      <div className="min-h-0 flex-1">
        {!profileLoaded ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center" role={profileError ? 'alert' : 'status'}>
            {profileError ? (
              <>
                <p className="text-sm" style={{ color: 'var(--color-error)' }}>{t('profileLoadFailed')}</p>
                {profileError !== t('profileLoadFailed') && <p className="text-xs" style={{ color: 'var(--color-text-muted)' }}>{profileError}</p>}
                <button
                  type="button"
                  onClick={onRetryProfile}
                  className="rounded-md border px-4 py-2 text-sm"
                  style={{ borderColor: 'var(--border-base)', color: 'var(--color-text-primary)' }}
                >
                  {t('retry')}
                </button>
              </>
            ) : (
              <>
                <Loader2 className="h-5 w-5 animate-spin" style={{ color: 'var(--color-accent-500)' }} />
                <p className="text-sm" style={{ color: 'var(--color-text-muted)' }}>{t('avatarProfile.loading')}</p>
              </>
            )}
          </div>
        ) : editMode && profile ? (
          <div className="flex h-full flex-col items-center justify-center gap-4 p-6">
            <h2 className="text-lg font-semibold">{canEnter ? t('welcomeBack') : t('initBooting')}</h2>
            <div
              className="flex aspect-square w-full max-w-[360px] items-center justify-center overflow-hidden rounded-md border"
              style={{ borderColor: 'var(--border-subtle)', background: 'var(--color-bg-sunken)' }}
            >
              {profile.avatarSnapshot ? (
                <img
                  src={profile.avatarSnapshot}
                  alt={profile.nickname || profile.username}
                  className="h-full w-full object-contain [image-rendering:pixelated]"
                />
              ) : (
                <span className="text-sm" style={{ color: 'var(--color-text-muted)' }}>{t('avatarProfile.unavailable')}</span>
              )}
            </div>
            {entering ? (
              <div className="flex items-center gap-2 text-sm" style={{ color: 'var(--color-accent-500)' }}>
                <Loader2 className="h-4 w-4 animate-spin" />
                {t('homeOpenMainApp')}
              </div>
            ) : canEnter ? (
              <button
                type="button"
                onClick={onEnter}
                className="rounded-md px-8 py-3 text-sm font-semibold"
                style={{ background: 'var(--color-accent-500)', color: 'var(--color-accent-foreground)' }}
              >
                {t('enterApp')}
              </button>
            ) : (
              <div className="flex items-center gap-2 text-sm" style={{ color: 'var(--color-text-muted)' }}>
                <Loader2 className="h-4 w-4 animate-spin" />
                {t('waitForInit')}
              </div>
            )}
          </div>
        ) : profile ? (
          <div className="flex h-full min-h-0 flex-col">
            <div className="shrink-0 px-5 pb-3 pt-1">
              <h2 className="text-xl font-semibold" style={{ fontFamily: 'var(--font-family-display)' }}>{t('onboardingTitle')}</h2>
              <p className="mt-1 text-xs" style={{ color: 'var(--color-text-muted)' }}>{t('onboardingSubtitle')}</p>
            </div>
            <div className="min-h-0 flex-1">
              <AvatarProfileSetup profile={profile} onUpdated={onUpdated} />
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ProgressInfoBlock({ info }: { info: ProgressInfo }) {
  const { t } = useI18n();
  const { status, progress, initialized, failed } = info;
  const barWidth = failed || initialized ? '100%' : progress > 0 ? `${progress}%` : undefined;
  const isPulsing = !initialized && !failed && progress === 0;
  const subStatus = failed
    ? t('initFailed')
    : progress > 0 && progress < 100
    ? `${t('homeProgressDownloading')} ${progress}%`
    : initialized
    ? t('homeProgressReady')
    : t('homeProgressInitializing');

  return (
    <div role="status" className="flex items-center gap-2">
      {failed ? (
        <TriangleAlert className="size-4 shrink-0" style={{ color: 'var(--color-error)' }} />
      ) : initialized ? (
        <Check className="size-4 shrink-0" style={{ color: 'var(--color-success)' }} />
      ) : (
        <Loader2 className="size-4 shrink-0 animate-spin motion-reduce:animate-none" style={{ color: 'var(--color-accent-500)' }} />
      )}
      <span className="min-w-0 flex-1 truncate text-xs font-medium" style={{ color: 'var(--color-text-primary)' }}>{status}</span>
      <span className="shrink-0 font-mono text-xs" style={{ color: failed ? 'var(--color-error)' : 'var(--color-text-muted)' }}>{subStatus}</span>
      {!initialized && !failed && (
        <div className="relative h-1 w-24 overflow-hidden rounded-full" style={{ backgroundColor: 'var(--color-bg-sunken)' }}>
          <div
            className={`absolute inset-y-0 left-0 rounded-full transition-all duration-(--motion-base) ${isPulsing ? 'w-full animate-[pulse_2s_ease-in-out_infinite] opacity-50 motion-reduce:animate-none' : ''}`}
            style={{ width: barWidth, backgroundColor: 'var(--color-accent-500)' }}
          />
        </div>
      )}
    </div>
  );
}
