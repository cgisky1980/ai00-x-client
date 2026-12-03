/**
 * 创作数据快照（JSON）：由 React 侧产出，插件壳通过 `ctx.invoke`
 * 写到当前创作目录 `<workbenchRoot>/<creationId>/creation.json`。
 *
 * 内容 = 作品可读数据（风格 / 歌词 / 参数 / 样例元数据），
 * 不含生成中标志；权威运行状态仍由创作引擎持有。
 */

import type { Creation } from '@/tools/acestep/create/types';

export interface CreationFilePayload {
  id: string;
  title: string;
  /** 格式化后的 JSON 文本（直接落盘）。 */
  json: string;
}

export function creationFilePayload(creation: Creation): CreationFilePayload {
  const data = {
    version: 1,
    id: creation.id,
    title: creation.title,
    type: creation.type,
    createdAt: creation.createdAt,
    updatedAt: creation.updatedAt,
    aiModel: creation.aiModel ?? null,
    style: {
      input: creation.styleInput ?? '',
      caption: creation.optimizedCaption ?? '',
      captionZh: creation.optimizedCaptionZh ?? '',
    },
    params: creation.params,
    lyrics: creation.lyricsSegments,
    tracks: creation.tracks,
    samples: creation.samples,
  };
  return {
    id: creation.id,
    title: creation.title,
    json: `${JSON.stringify(data, null, 2)}\n`,
  };
}
