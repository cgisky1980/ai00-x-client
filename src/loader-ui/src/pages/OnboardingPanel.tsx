import { Loader2 } from 'lucide-react';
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
      <div className="shrink-0 p-3 pb-0">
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
            <div className="shrink-0 px-4 pt-2">
              <h2 className="text-base font-semibold">{t('onboardingTitle')}</h2>
              <p className="mt-0.5 text-xs" style={{ color: 'var(--color-text-muted)' }}>{t('onboardingSubtitle')}</p>
            </div>
            <div className="h-full min-h-0 flex-1">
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
    <div
      className="flex flex-col gap-2 rounded-md border px-4 py-3"
      style={{ borderColor: 'var(--border-base)', backgroundColor: 'var(--element-bg-base)' }}
    >
      <div className="flex min-h-[20px] items-center gap-2">
        {failed ? (
          <span className="text-base font-bold" style={{ color: 'var(--color-error)' }}>!</span>
        ) : initialized ? (
          <span className="text-base font-bold" style={{ color: 'var(--color-accent-500)' }}>✓</span>
        ) : (
          <Loader2 className="h-4 w-4 animate-spin" style={{ color: 'var(--color-accent-500)', animationDuration: '1.5s' }} />
        )}
        <span className="truncate text-sm font-medium" style={{ color: 'var(--color-text-primary)' }}>{status}</span>
      </div>
      <div className="relative h-1.5 w-full overflow-hidden rounded-full" style={{ backgroundColor: 'var(--element-bg-base)' }}>
        <div
          className={`absolute left-0 top-0 h-full rounded-full transition-all duration-(--motion-base) ${isPulsing ? 'w-full animate-[pulse_2s_ease-in-out_infinite] opacity-50 motion-reduce:animate-none' : ''}`}
          style={{ width: barWidth, backgroundColor: failed ? 'var(--color-error)' : 'var(--color-accent-500)' }}
        />
      </div>
      <div className="font-mono text-xs tracking-widest" style={{ color: 'var(--color-text-muted)' }}>{subStatus}</div>
    </div>
  );
}
