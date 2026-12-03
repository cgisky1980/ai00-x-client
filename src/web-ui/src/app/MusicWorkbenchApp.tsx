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
import { creationFilePayload, type CreationFilePayload } from './musicCreationFile';
import './MusicWorkbenchApp.scss';

interface MusicWorkbenchAppProps {
  /** 当前创作变化时上报宿主：右侧对话按创作绑定会话。 */
  onActiveCreation?: (creation: { id: string; title: string } | null) => void;
  /** 创作 JSON 快照交给插件壳落盘（ctx.invoke），bundle 不直接写文件。 */
  onCreationFiles?: (files: CreationFilePayload) => void;
}

const MusicWorkbenchApp: React.FC<MusicWorkbenchAppProps> = ({
  onActiveCreation,
  onCreationFiles,
}) => {
  const { t } = useI18n('acestep');
  const initialize = useCreateStore((s) => s.initialize);
  const activeCreation = useCreateStore((s) => s.creations.find((c) => c.id === s.activeId));
  const loaded = useCreateStore((s) => s.loaded);
  const activeId = activeCreation?.id;
  const activeTitle = activeCreation?.title;

  useEffect(() => {
    void initialize();
  }, [initialize]);

  // 创作切换 → 上报宿主，右侧对话切到该创作自己的会话。
  // store 加载完成后再报，避免先用空状态建一个多余的 studio 会话。
  useEffect(() => {
    if (!loaded) return;
    if (activeId) onActiveCreation?.({ id: activeId, title: activeTitle ?? '' });
    else onActiveCreation?.(null);
  }, [loaded, activeId, activeTitle, onActiveCreation]);

  // 创作 JSON 快照交给插件壳落盘（ctx.invoke → write_file_content），
  // 由壳层做防抖与重试；bundle 不直接调用宿主文件 API。
  useEffect(() => {
    if (!loaded || !activeCreation) return;
    onCreationFiles?.(creationFilePayload(activeCreation));
  }, [loaded, activeCreation, onCreationFiles]);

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
