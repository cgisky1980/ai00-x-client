import { useCallback, useEffect, useMemo, useState } from 'react';
import { AvatarPreview, createProfileAvatarHost, type ProfileAvatarHost } from 'aa-avatar-host';
import { IndexedDbAvatarStore } from 'aa-avatar-installer';
import { stablePackKey, type AvatarSelection, type PackRef } from 'aa-avatar-contracts';

const PREVIEW_BASE_URL = '/avatar-preview/';
const PREVIEW_STORE_NAME = 'aa-avatar-preview-studio';
const CURATED_STORAGE_KEY = 'ai00-x:action-studio:curated';
/** Dev-only: replace Short_Bob's textures with the AI short-bob preview. */
const AI_HAIR_PARAM = new URLSearchParams(window.location.search).get('hair');
const AI_HAIR_PREVIEW = AI_HAIR_PARAM === 'ai' || AI_HAIR_PARAM === 'source';
const AI_HAIR_TEXTURE_OVERRIDE = AI_HAIR_PARAM === 'ai';
if (AI_HAIR_TEXTURE_OVERRIDE) {
  (globalThis as { __AA_AVATAR_SKIP_PIXEL_DIGEST__?: boolean }).__AA_AVATAR_SKIP_PIXEL_DIGEST__ = true;
}
const AI_HAIR_OVERRIDE: Readonly<Record<string, string>> = {
  'sha256:2905f30c1ca08b74c1561ca5fb004749933536ab931d40b6a178b33c5e60094f': '/hair-preview/hair-F.webp',
  'sha256:af871e4fa55ea0653e64d90d56a1c88f379f046cbf4132fd85c1b02c13d6eaa5': '/hair-preview/hair-F.png',
  'sha256:6acdcede875e0a8c834534855493aa3a526599d67d83f275d6204b8f15b0627d': '/hair-preview/hair-B.webp',
  'sha256:af2d502b03265097d08b8ca55726884bb22e8ed0d090c3b938400790d286bb46': '/hair-preview/hair-B.png',
  'sha256:bf37c78bfcb3246b703c20efa25c49aa7c5e325ca81079a8585a9d53ecda507b': '/hair-preview/hair-L.webp',
  'sha256:10c8275fac500c385a8c302227192bd1ccf4aaf77ab54527f831579fd813bee2': '/hair-preview/hair-L.png',
  'sha256:5c87c92177a9b286251ad87f36cb2d2059a1564ddcaf75c2239d32f43b6788b3': '/hair-preview/mask-F.png',
  'sha256:172601b212fd060ecd362c713f860d6269fea82d12a0cfa621f1b7786d4dea8b': '/hair-preview/mask-B.png',
  'sha256:42ab82ad187e1de5f76c069c90cab791a2a65877b0ca0ce8f98334b1733e5026': '/hair-preview/mask-L.png',
  'sha256:44cd0707211ec41e394597d5ba0d62134568becf337089ff00fa8ef949bee124': '/hair-preview/mask-R.png',
};
const AI_HAIR_MESH_DIRECTIONS = ['F', 'B', 'L', 'R'] as const;
const DIRECTIONS = [
  { id: 'F', label: '前' },
  { id: 'B', label: '后' },
  { id: 'L', label: '左' },
  { id: 'R', label: '右' },
] as const;

type Direction = (typeof DIRECTIONS)[number]['id'];
type Phase = 'Start' | 'Loop' | 'End';
type LoadStatus = 'loading' | 'ready' | 'error';
type ActionStatus = 'idle' | 'saving' | 'applying' | 'saved' | 'applied' | 'error';

interface ActionRow {
  key: string;
  familyId: string;
  name: string;
  category: string;
  clipCount: number;
  phases: string[];
  directions: string[];
  phasesByDirection?: Record<string, string[]>;
  ref: PackRef;
}

interface CatalogAction {
  packageId: string;
  familyId: string;
  name: string;
  category: string;
  clipCount: number;
  phases: string[];
  directions: string[];
  phasesByDirection?: Record<string, string[]>;
}

function readCurated(): Set<string> {
  try {
    const raw = localStorage.getItem(CURATED_STORAGE_KEY);
    const value = raw ? JSON.parse(raw) as unknown : [];
    return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
  } catch {
    return new Set();
  }
}

function persistCurated(actions: Set<string>): void {
  try {
    localStorage.setItem(CURATED_STORAGE_KEY, JSON.stringify([...actions].sort()));
  } catch {
    // 本地存储不可用时只保留内存态。
  }
}

function readActionRows(host: ProfileAvatarHost, catalog: Map<string, CatalogAction>): ActionRow[] {
  return host.catalog.nodes
    .filter((node) => node.manifest.type === 'action-family')
    .map((node) => {
      const meta = catalog.get(node.ref.packageId);
      const familyId = meta?.familyId ?? node.ref.packageId.split('/').at(-1) ?? node.ref.packageId;
      return {
        key: stablePackKey(node.ref),
        familyId,
        name: meta?.name ?? (node.manifest.compatibility.action || familyId),
        category: meta?.category ?? '其它',
        clipCount: meta?.clipCount ?? 0,
        phases: meta?.phases ?? [],
        directions: meta?.directions ?? [],
        phasesByDirection: meta?.phasesByDirection,
        ref: node.ref,
      };
    })
    .sort((left, right) => left.category.localeCompare(right.category) || left.name.localeCompare(right.name));
}

function phasesFor(row: ActionRow | undefined, direction: Direction): string[] {
  if (!row) return [];
  const byDirection = row.phasesByDirection?.[direction];
  if (byDirection && byDirection.length > 0) return byDirection;
  if (!row.phasesByDirection) return row.phases;
  return [];
}

function supportsDirection(row: ActionRow | undefined, direction: Direction): boolean {
  if (!row) return false;
  return phasesFor(row, direction).length > 0;
}

function preferredPhase(row: ActionRow | undefined, direction: Direction): Phase {
  const phases = phasesFor(row, direction);
  if (phases.includes('Loop')) return 'Loop';
  if (phases.includes('Start')) return 'Start';
  if (phases.includes('End')) return 'End';
  return 'Loop';
}

function preferredDirection(row: ActionRow | undefined): Direction {
  if (!row) return 'R';
  if (supportsDirection(row, 'R')) return 'R';
  if (supportsDirection(row, 'F')) return 'F';
  if (supportsDirection(row, 'B')) return 'B';
  return 'L';
}

const studioHost = createProfileAvatarHost({
  baseUrl: PREVIEW_BASE_URL,
  store: new IndexedDbAvatarStore(PREVIEW_STORE_NAME),
});
let studioHostPromise: Promise<ProfileAvatarHost> | undefined;

/** One shared open per page: React StrictMode must not abort the 30MB install. */
function openStudioHost(): Promise<ProfileAvatarHost> {
  studioHostPromise ??= studioHost({ avatarData: null, avatarSetupRequired: true });
  return studioHostPromise;
}

async function postJson(url: string, body: unknown): Promise<{ ok: boolean; error?: string; count?: number }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return await response.json() as { ok: boolean; error?: string; count?: number };
}

export default function App() {
  const [host, setHost] = useState<ProfileAvatarHost>();
  const [catalog, setCatalog] = useState<Map<string, CatalogAction>>(new Map());
  const [loadStatus, setLoadStatus] = useState<LoadStatus>('loading');
  const [loadError, setLoadError] = useState('');
  const [selectedKey, setSelectedKey] = useState<string>();
  const [direction, setDirection] = useState<Direction>('R');
  const [phase, setPhase] = useState<Phase>('Loop');
  const [playToken, setPlayToken] = useState(0);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('全部');
  const [curated, setCurated] = useState<Set<string>>(readCurated);
  const [actionStatus, setActionStatus] = useState<ActionStatus>('idle');
  const [actionMessage, setActionMessage] = useState('');
  const [meshReady, setMeshReady] = useState(!AI_HAIR_TEXTURE_OVERRIDE);

  useEffect(() => {
    if (!AI_HAIR_TEXTURE_OVERRIDE) return;
    let cancelled = false;
    void Promise.all(AI_HAIR_MESH_DIRECTIONS.map(async (item) => {
      const file = item === 'R' ? 'L' : item;
      const response = await fetch(`/hair-preview/mesh-${file}.json`);
      if (!response.ok) throw new Error(`Hair mesh missing: mesh-${file}.json`);
      const value = await response.json() as { mesh?: { verts?: number[][]; tris?: number[] } };
      const verts = value.mesh?.verts;
      const tris = value.mesh?.tris;
      if (!verts || !tris) throw new Error(`Hair mesh malformed: mesh-${file}.json`);
      return [item, { verts, tris }] as const;
    })).then((meshes) => {
      if (cancelled) return;
      const override: Record<string, { verts: number[][]; tris: number[] }> = {};
      for (const [item, mesh] of meshes) {
        override[`Hair|Short_Bob|${item}`] = mesh;
      }
      (globalThis as { __AA_AVATAR_MESH_OVERRIDE__?: typeof override }).__AA_AVATAR_MESH_OVERRIDE__ = override;
      setMeshReady(true);
    }).catch((reason: unknown) => {
      if (cancelled) return;
      setLoadStatus('error');
      setLoadError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoadStatus('loading');
    const catalogRequest = fetch(`${PREVIEW_BASE_URL}action-catalog.json`)
      .then((response) => (response.ok ? response.json() : { actions: [] }))
      .then((value: { actions?: CatalogAction[] }) => value.actions ?? [])
      .catch(() => [] as CatalogAction[]);
    void Promise.all([openStudioHost(), catalogRequest])
      .then(([opened, actions]) => {
        if (cancelled) return;
        const byPackage = new Map(actions.map((action) => [action.packageId, action]));
        const openedRows = readActionRows(opened, byPackage);
        const initial = openedRows.find((row) => row.ref.packageId === opened.selection.action?.packageId) ?? openedRows[0];
        setCatalog(byPackage);
        setHost(opened);
        setSelectedKey(initial?.key);
        setLoadStatus('ready');
      })
      .catch((reason: unknown) => {
        studioHostPromise = undefined;
        if (cancelled) return;
        setLoadStatus('error');
        setLoadError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const rows = useMemo(
    () => (host ? readActionRows(host, catalog ?? new Map()) : []),
    [host, catalog],
  );
  const categories = useMemo(() => ['全部', ...new Set(rows.map((row) => row.category))], [rows]);
  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (category !== '全部' && row.category !== category) return false;
      if (!keyword) return true;
      return row.name.toLowerCase().includes(keyword)
        || row.familyId.toLowerCase().includes(keyword)
        || row.category.toLowerCase().includes(keyword);
    });
  }, [rows, query, category]);
  const selected = useMemo(
    () => rows.find((row) => row.key === selectedKey) ?? rows[0],
    [rows, selectedKey],
  );

  // Keep the preview on a supported direction/phase for the selected action.
  useEffect(() => {
    if (!selected) return;
    if (!supportsDirection(selected, direction)) setDirection(preferredDirection(selected));
    if (!phasesFor(selected, direction).includes(phase)) setPhase(preferredPhase(selected, direction));
    setPlayToken((value) => value + 1);
    // The action key is the only trigger; direction/phase changes are handled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.key]);

  useEffect(() => {
    if (!selected) return;
    if (!phasesFor(selected, direction).includes(phase)) setPhase(preferredPhase(selected, direction));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [direction]);

  const previewSelection = useMemo<AvatarSelection | undefined>(() => {
    if (!host) return undefined;
    if (!AI_HAIR_PREVIEW) return { ...host.selection, graphRevision: host.graph.graphRevision };
    const shortBob = host.catalog.nodes.find((node) => node.ref.packageId.includes('hair-short-bob'));
    const hair = shortBob?.manifest.assets.find((asset) => asset.assetId.includes('hair-short-bob-f-'));
    if (!hair) return { ...host.selection, graphRevision: host.graph.graphRevision };
    return {
      ...host.selection,
      slots: { ...host.selection.slots, Hair: hair },
      graphRevision: host.graph.graphRevision,
    };
  }, [host]);

  const previewSource = useMemo(() => {
    if (!host) return undefined;
    if (!AI_HAIR_TEXTURE_OVERRIDE) return host.source;
    const source = host.source;
    return new Proxy(source, {
      get(target, prop) {
        if (prop === 'readBlob') {
          return async (digest: string, signal?: AbortSignal) => {
            const url = AI_HAIR_OVERRIDE[digest];
            if (url) {
              const response = await fetch(url, { signal });
              if (!response.ok) throw new Error(`Hair preview asset missing: ${url}`);
              return new Uint8Array(await response.arrayBuffer());
            }
            return target.readBlob(digest, signal);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as typeof source;
  }, [host]);

  const toggle = useCallback((familyId: string) => {
    setCurated((previous) => {
      const next = new Set(previous);
      if (next.has(familyId)) next.delete(familyId);
      else next.add(familyId);
      persistCurated(next);
      return next;
    });
    setActionStatus('idle');
    setActionMessage('');
  }, []);

  const selectAllFiltered = useCallback(() => {
    setCurated((previous) => {
      const next = new Set(previous);
      for (const row of filtered) next.add(row.familyId);
      persistCurated(next);
      return next;
    });
  }, [filtered]);

  const clearCurated = useCallback(() => {
    setCurated(new Set());
    persistCurated(new Set());
  }, []);

  const saveToProject = useCallback(async () => {
    setActionStatus('saving');
    setActionMessage('');
    try {
      const result = await postJson('/api/curated', { actions: [...curated] });
      if (!result.ok) throw new Error(result.error || '保存失败');
      persistCurated(curated);
      setActionStatus('saved');
      setActionMessage(`已写入 curated-actions.json（${result.count ?? curated.size} 个）`);
    } catch (reason) {
      setActionStatus('error');
      setActionMessage(reason instanceof Error ? reason.message : String(reason));
    }
  }, [curated]);

  const applyToApp = useCallback(async () => {
    setActionStatus('applying');
    setActionMessage('');
    try {
      const saved = await postJson('/api/curated', { actions: [...curated] });
      if (!saved.ok) throw new Error(saved.error || '保存失败');
      const applied = await postJson('/api/apply', {});
      if (!applied.ok) throw new Error(applied.error || '应用失败');
      setActionStatus('applied');
      setActionMessage('已应用到桌宠 bootstrap；重新构建/重启客户端后生效。');
    } catch (reason) {
      setActionStatus('error');
      setActionMessage(reason instanceof Error ? reason.message : String(reason));
    }
  }, [curated]);

  const resetPreviewCache = useCallback(async () => {
    await new Promise<void>((resolve) => {
      const request = indexedDB.deleteDatabase(PREVIEW_STORE_NAME);
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    });
    location.reload();
  }, []);

  return (
    <div className="studio">
      <aside className="studio__sidebar">
        <header className="studio__header">
          <h1 className="studio__title">动作库</h1>
          <p className="studio__summary">全量 {rows.length} 个动作 · 已勾选 {curated.size}</p>
          <input
            className="studio__search"
            type="search"
            placeholder="搜索动作名 / 分类 / ID"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <div className="studio__categories">
            {categories.map((entry) => (
              <button
                key={entry}
                type="button"
                className="studio__category"
                data-active={entry === category}
                onClick={() => setCategory(entry)}
              >
                {entry}
              </button>
            ))}
          </div>
          <div className="studio__bulk">
            <button type="button" className="studio__link" onClick={selectAllFiltered}>全选当前筛选</button>
            <button type="button" className="studio__link" onClick={clearCurated}>清空勾选</button>
          </div>
        </header>
        <ul className="studio__list">
          {filtered.map((row) => (
            <li
              key={row.key}
              className="studio__item"
              data-active={row.key === selected?.key}
              onClick={() => setSelectedKey(row.key)}
            >
              <input
                className="studio__checkbox"
                type="checkbox"
                checked={curated.has(row.familyId)}
                aria-label={`勾选 ${row.name}`}
                onClick={(event) => event.stopPropagation()}
                onChange={() => toggle(row.familyId)}
              />
              <span className="studio__item-body">
                <span className="studio__name">{row.name}</span>
                <span className="studio__meta">{row.category} · {row.clipCount} clips · {row.directions.join('/')}</span>
              </span>
            </li>
          ))}
        </ul>
      </aside>

      <main className="studio__preview">
        {loadStatus === 'loading' && (
          <p className="studio__status" role="status">
            正在加载全量动作预览包（首次解压约 30MB）…
          </p>
        )}
        {loadStatus === 'error' && (
          <div className="studio__error" role="alert">
            <p>预览包加载失败：{loadError}</p>
            <p>先运行 pnpm --dir packages/aa-avatar-packs run build:preview 生成预览包。</p>
            <button type="button" className="studio__button" onClick={() => void resetPreviewCache()}>
              清除预览缓存并重试
            </button>
          </div>
        )}
        {loadStatus === 'ready' && meshReady && host && previewSource && previewSelection && selected && (
          <>
            <div className="studio__stage">
              <AvatarPreview
                source={previewSource}
                selection={previewSelection}
                direction={direction}
                ready
                width={448}
                height={448}
                scale={1}
                zoom={1.75}
                antialias
                textureScaleMode="linear"
                switchActionInPlace
                actionName={selected.name}
                actionPhase={phase}
                playToken={playToken}
                onError={(reason: unknown) => {
                  setLoadStatus('error');
                  setLoadError(reason instanceof Error ? reason.message : String(reason));
                }}
              />
            </div>

            <div className="studio__directions">
              {DIRECTIONS.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  className="studio__direction"
                  data-active={entry.id === direction}
                  disabled={!supportsDirection(selected, entry.id)}
                  title={supportsDirection(selected, entry.id) ? undefined : '该动作没有这个方向'}
                  onClick={() => setDirection(entry.id)}
                >
                  {entry.label}
                </button>
              ))}
            </div>

            <div className="studio__directions">
              {([['Start', '起'], ['Loop', '循环'], ['End', '收']] as const).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  className="studio__direction"
                  data-active={value === phase}
                  disabled={!phasesFor(selected, direction).includes(value)}
                  onClick={() => {
                    setPhase(value);
                    setPlayToken((token) => token + 1);
                  }}
                >
                  {label}
                </button>
              ))}
              <button
                type="button"
                className="studio__direction"
                onClick={() => setPlayToken((token) => token + 1)}
              >
                重播
              </button>
            </div>

            <div className="studio__selected">
              <span className="studio__selected-name">{selected.name}</span>
              <span className="studio__selected-meta">
                {selected.category} · {selected.phases.join('/') || '—'} · {selected.clipCount} clips
              </span>
              <code className="studio__family">{selected.familyId}</code>
            </div>

            <div className="studio__actions">
              <button
                type="button"
                className="studio__button"
                data-primary={curated.has(selected.familyId)}
                onClick={() => toggle(selected.familyId)}
              >
                {curated.has(selected.familyId) ? '已加入' : '加入待选'}
              </button>
              <button type="button" className="studio__button" onClick={() => void saveToProject()}>
                保存到工程
              </button>
              <button
                type="button"
                className="studio__button"
                data-primary
                onClick={() => void applyToApp()}
                disabled={actionStatus === 'applying'}
              >
                {actionStatus === 'applying' ? '应用中…' : '应用并打包'}
              </button>
            </div>

            {actionMessage && (
              <p className="studio__message" data-status={actionStatus}>{actionMessage}</p>
            )}
            <p className="studio__hint">
              勾选后「应用并打包」会写入 packages/aa-avatar-packs/curated-actions.json 并运行 apply:actions；
              之后重新构建 underlay 并重启客户端即可看到新动作。
            </p>
          </>
        )}
      </main>
    </div>
  );
}
