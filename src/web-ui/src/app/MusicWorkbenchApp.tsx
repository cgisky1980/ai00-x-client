/**
 * MusicWorkbenchApp — 音乐创作工作台（插件 scene:page 的 React 根）。
 *
 * 布局遵循工作台规范：左栏作品列表（CreationList）+ 主区系列栏 + 创作台
 * （CreateSection 隐藏内部列表）。创作/生成/模型/会话链路全部复用乐窗实现，
 * 不重复实现生成逻辑。
 */

import React, { useEffect } from 'react';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import CreateSection from '@/tools/acestep/create/CreateSection';
import CreationList from '@/tools/acestep/create/CreationList';
import { useCreateStore } from '@/tools/acestep/create/createStore';
import './MusicWorkbenchApp.scss';

const MusicWorkbenchApp: React.FC = () => {
  const { t } = useI18n('acestep');
  const initialize = useCreateStore((s) => s.initialize);
  const activeCreation = useCreateStore((s) => s.creations.find((c) => c.id === s.activeId));

  useEffect(() => {
    void initialize();
  }, [initialize]);

  return (
    <div className="ai00-x-wb-layout ai00x-mwx">
      <aside className="ai00-x-wb-layout__rail ai00x-mwx__rail">
        <CreationList hideCollapse />
      </aside>
      <section className="ai00-x-wb-layout__main ai00x-mwx__main">
        <header className="ai00x-mwx__bar">
          <span className="ai00x-mwx__bar-title">
            {activeCreation ? activeCreation.title : t('create.listTitle')}
          </span>
          {activeCreation && (
            <>
              <span className={`ai00x-mwx__badge ai00x-mwx__badge--${activeCreation.type}`}>
                {activeCreation.type === 'quick'
                  ? t('create.typeQuick')
                  : activeCreation.type === 'remix'
                    ? t('create.typeRemix')
                    : t('create.typeTrack')}
              </span>
              <span className="ai00x-mwx__bar-meta">
                {activeCreation.type === 'track'
                  ? t('create.listTrackStat', {
                      tracks: activeCreation.tracks.length,
                      samples: activeCreation.samples.length,
                    })
                  : t('create.listSampleCount', { count: activeCreation.samples.length })}
              </span>
            </>
          )}
        </header>
        <div className="ai00x-mwx__body">
          <CreateSection hideList />
        </div>
      </section>
    </div>
  );
};

export default MusicWorkbenchApp;
