import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Button, label } from '@ai00-x/design-system';
import { stableAssetKey, stablePackKey, validateAvatarSelection } from 'aa-avatar-contracts';
import type { AvatarSelection, ClipDirection } from 'aa-avatar-contracts';
import {
  AVATAR_EDITOR_DIRECTIONS,
  AVATAR_EDITOR_SKIN_COVERAGE,
  avatarEditorColorFields,
  avatarEditorColorFieldsInCategory,
  avatarEditorColorPalette,
  createSaveModel,
  directionForPreviewKey,
  getAvatarSaveReadiness,
  removeAvatarStyle,
  resetAvatarColorChannel,
  selectAvatarAction,
  selectAvatarStyle,
  setAvatarColorChannel,
} from './logic';
import type {
  AvatarEditorActionOption,
  AvatarEditorCatalog,
  AvatarEditorCategory,
  AvatarEditorColorField,
  AvatarEditorInstallRequest,
  AvatarEditorStyleOption,
  AvatarPreviewProps,
} from './types';
import './editor.css';

export interface AvatarEditorProps {
  /** Unknown by design: legacy or malformed persisted records are surfaced, never migrated implicitly. */
  value: unknown;
  catalog: AvatarEditorCatalog;
  onChange: (selection: AvatarSelection) => void;
  onSave: (selection: AvatarSelection) => void;
  onInstall?: (request: AvatarEditorInstallRequest) => void;
  /** Loader setup chooses a look only; the runtime owns its action. */
  showActions?: boolean;
  /** Semantic categories the host does not want to expose (e.g. outfit during first-run setup). */
  hiddenGroups?: readonly string[];
  /** Fits the editor into the loader's fixed setup region with internal scrolling. */
  compact?: boolean;
  /** The host owns Pixi/canvas lifecycle and renders the controlled preview. */
  renderPreview: (props: AvatarPreviewProps) => ReactNode;
}

const ACTIONS_CATEGORY = '__actions__';
const DIRECTION_LABELS: Readonly<Record<ClipDirection, string>> = {
  F: '前',
  B: '后',
  L: '左',
  R: '右',
};

const styleIdentity = (style: AvatarEditorStyleOption) => style.id;
const actionIdentity = (action: AvatarEditorActionOption) => action.id;

function CategoryIcon({ id }: { id: string }) {
  const shape = (() => {
    switch (id) {
      case 'skin':
        return (
          <>
            <circle cx="12" cy="5" r="1" />
            <path d="m9 20 3-6 3 6" />
            <path d="m6 8 6 2 6-2" />
            <path d="M12 10v4" />
          </>
        );
      case 'face':
        return (
          <>
            <circle cx="12" cy="12" r="10" />
            <path d="M8 14s1.5 2 4 2 4-2 4-2" />
            <path d="M9 9h.01M15 9h.01" />
          </>
        );
      case 'hair':
        return (
          <>
            <circle cx="6" cy="6" r="3" />
            <path d="M8.12 8.12 12 12" />
            <path d="M20 4 8.12 15.88" />
            <circle cx="6" cy="18" r="3" />
            <path d="M14.8 14.8 20 20" />
          </>
        );
      case 'outfit':
        return (
          <path d="M20.38 3.46 16 2a4 4 0 0 1-8 0L3.62 3.46a2 2 0 0 0-1.34 2.23l.58 3.47a1 1 0 0 0 .99.84H6v10c0 1.1.9 2 2 2h8a2 2 0 0 0 2-2V10h2.15a1 1 0 0 0 .99-.84l.58-3.47a2 2 0 0 0-1.34-2.23z" />
        );
      case 'shoes':
        return (
          <>
            <path d="M4 16v-2.38C4 11.5 2.97 10.5 3 8c.03-2.72 1.49-6 4.5-6C9.37 2 10 3.8 10 5.5c0 3.11-2 5.66-2 8.68V16a2 2 0 1 1-4 0Z" />
            <path d="M20 20v-2.38c0-2.12 1.03-3.12 1-5.62-.03-2.72-1.49-6-4.5-6C14.63 6 14 7.8 14 9.5c0 3.11 2 5.66 2 8.68V20a2 2 0 1 0 4 0Z" />
            <path d="M16 17h4" />
            <path d="M4 13h4" />
          </>
        );
      case 'accessory':
        return (
          <>
            <circle cx="6" cy="15" r="4" />
            <circle cx="18" cy="15" r="4" />
            <path d="M14 15a2 2 0 0 0-4 0" />
            <path d="M2.5 13 5 7c.7-1.3 1.4-2 3-2" />
            <path d="M21.5 13 19 7c-.7-1.3-1.5-2-3-2" />
          </>
        );
      case ACTIONS_CATEGORY:
        return <path d="m7 4 13 8-13 8Z" />;
      default:
        return (
          <>
            <path d="M8.3 10a.7.7 0 0 1-.626-1.079L11.4 3a.7.7 0 0 1 1.198-.043L16.3 8.9a.7.7 0 0 1-.572 1.1Z" />
            <rect x="3" y="14" width="7" height="7" rx="1" />
            <circle cx="17.5" cy="17.5" r="3.5" />
          </>
        );
    }
  })();
  return (
    <svg
      className="aa-avatar-editor__category-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {shape}
    </svg>
  );
}

function ColorField({ field, value, defaultValue, dualColor, palette, disabled, onSelect, onReset }: {
  field: AvatarEditorColorField;
  value?: string;
  defaultValue?: string;
  dualColor: boolean;
  palette: readonly string[];
  disabled: boolean;
  onSelect: (color: string) => void;
  onReset: () => void;
}) {
  const id = useId();
  const colorKey = field.key;
  // Previously stored custom colors remain visible and selectable, but new
  // colors can only be chosen from the authored button palette.
  const colors = value && !palette.includes(value) ? [value, ...palette] : palette;
  const baseLabel = colorKey === 'Arm' ? label('avatarEditor.skinColor', '肤色') : colorKey;
  const channelLabel = field.channel === 'secondary'
    ? label('avatarEditor.secondaryColor', '第二色')
    : dualColor ? label('avatarEditor.primaryColor', '第一色') : undefined;
  const displayLabel = channelLabel ? `${baseLabel} · ${channelLabel}` : baseLabel;
  return (
    <fieldset className="aa-avatar-editor__field" disabled={disabled}>
      <legend className="aa-avatar-editor__field-label" title={colorKey === 'Arm' ? '肤色 · Arm' : colorKey}>{displayLabel}</legend>
      <div className="aa-avatar-editor__swatches" role="group" aria-label={`${displayLabel} · ${label('avatarEditor.presetColors', '预设颜色')}`} aria-describedby={id}>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="aa-avatar-editor__swatch aa-avatar-editor__swatch--default"
          aria-label={`${displayLabel} · ${label('avatarEditor.defaultColor', '默认颜色')}`}
          aria-pressed={value === undefined}
          onClick={onReset}
        >
          {label('avatarEditor.defaultColorShort', '默认')}
        </Button>
        {colors.map((color, index) => (
          <Button
            key={color}
            type="button"
            size="icon"
            variant="ghost"
            className="aa-avatar-editor__swatch"
            aria-label={`${displayLabel} · ${label('avatarEditor.presetColors', '预设颜色')} ${index + 1}`}
            aria-pressed={value === color}
            title={displayLabel}
            onClick={() => onSelect(color)}
          >
            <span className="aa-avatar-editor__swatch-color" style={{ backgroundColor: color }} aria-hidden="true" />
          </Button>
        ))}
      </div>
      <span id={id} className="aa-avatar-editor__field-value aa-avatar-editor__sr-only">
        {value ?? defaultValue ?? label('avatarEditor.sourceColor', '源图配色')}
      </span>
    </fieldset>
  );
}

/** Controlled avatar editor. Catalog/outfit rules stay in logic.ts; rendering stays here. */
export function AvatarEditor({
  value,
  catalog,
  onChange,
  onSave,
  onInstall,
  renderPreview,
  showActions = true,
  hiddenGroups,
  compact = false,
}: AvatarEditorProps) {
  const model = useMemo(() => createSaveModel(catalog), [catalog]);
  const contract = validateAvatarSelection(value);
  const readiness = getAvatarSaveReadiness(value, model);
  const ready = contract.ok && readiness.ready;
  const selection = ready && contract.ok ? contract.value : undefined;
  const [direction, setDirection] = useState<ClipDirection>('F');
  const [categoryId, setCategoryId] = useState<string>();
  const [slotId, setSlotId] = useState<string>();
  const [actionErrors, setActionErrors] = useState<readonly string[]>([]);
  const directionRefs = useRef(new Map<ClipDirection, HTMLButtonElement>());
  const editorId = useId();

  useEffect(() => setActionErrors([]), [value]);

  const categories = useMemo(() => {
    const visible = model.categories.filter((category) => !hiddenGroups?.includes(category.id));
    if (!showActions) return visible;
    return [...visible, { id: ACTIONS_CATEGORY, label: label('avatarEditor.actions', '动作'), slots: [] }];
  }, [model.categories, hiddenGroups, showActions]);

  const activeCategory: AvatarEditorCategory | undefined =
    categories.find((category) => category.id === categoryId) ?? categories[0];
  const activeIsActions = activeCategory?.id === ACTIONS_CATEGORY;
  const activeSlot = activeCategory?.slots.find((slot) => slot.id === slotId) ?? activeCategory?.slots[0];
  const slotStyles = useMemo(
    () => model.styles.filter((style) => style.slot === activeSlot?.id),
    [model.styles, activeSlot],
  );
  const selectedStyle = selection && activeSlot
    ? slotStyles.find((style) => stableAssetKey(selection.slots[activeSlot.id]) === style.id)
    : undefined;
  const installStyle = slotStyles.find((style) => !style.installed);
  const installAction = model.actions.find((action) => !action.installed);
  const selectedActionId = selection?.action ? stablePackKey(selection.action) : undefined;

  const colorFields = useMemo(
    () => (activeCategory && !activeIsActions
      ? avatarEditorColorFieldsInCategory(
        selection,
        model.styles,
        activeCategory.id,
        activeCategory.slots.map((slot) => slot.id),
      )
      : []),
    [selection, model.styles, activeCategory, activeIsActions],
  );
  const dualColorKeys = useMemo(
    () => new Set(colorFields.filter(field => field.channel === 'secondary').map(field => field.key)),
    [colorFields],
  );
  const colorDefaults = useMemo(() => {
    const defaults = new Map<string, string>();
    if (!selection) return defaults;
    for (const style of model.styles) {
      const asset = selection.slots[style.slot];
      if (!asset || stableAssetKey(asset) !== style.id || !style.colorSet) continue;
      for (const field of avatarEditorColorFields(selection, [style])) {
        const value = field.channel === 'primary' ? style.colorSet.p : style.colorSet.s;
        defaults.set(`${field.key}\0${field.channel}`, value);
      }
    }
    return defaults;
  }, [selection, model.styles]);

  const commit = useCallback((change: { selection?: AvatarSelection; errors: readonly string[] }) => {
    setActionErrors(change.errors);
    if (change.selection) onChange(change.selection);
  }, [onChange]);

  const requestInstall = (style: AvatarEditorStyleOption | undefined, action: AvatarEditorActionOption | undefined) => {
    if (!onInstall) return;
    const refs = style?.installableRefs ?? (action ? [action.pack] : []);
    const packageIds = style?.missingPackageIds ?? (action ? [action.pack.packageId] : []);
    if (refs.length > 0 || packageIds.length > 0) onInstall({ refs, packageIds });
  };

  const handleDirectionKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    const next = directionForPreviewKey(direction, event.key);
    if (!next) return;
    event.preventDefault();
    setDirection(next);
    directionRefs.current.get(next)?.focus();
  };

  const save = () => {
    if (!ready || !contract.ok) return;
    const latest = getAvatarSaveReadiness(value, model);
    if (latest.ready && contract.ok) onSave(contract.value);
  };

  return (
    <section className={`aa-avatar-editor${compact ? ' aa-avatar-editor--compact' : ''}`} aria-labelledby={`${editorId}-title`}>
      <header className="aa-avatar-editor__header">
        <h2 id={`${editorId}-title`}>{label('avatarEditor.title', '形象编辑')}</h2>
        <span className="aa-avatar-editor__status" role="status" data-ready={ready}>
          {ready ? label('avatarEditor.ready', '可保存') : label('avatarEditor.blocked', '需要处理')}
        </span>
      </header>

      <div className="aa-avatar-editor__layout">
        <div className="aa-avatar-editor__preview">
          <div className="aa-avatar-editor__viewport" role="region" aria-label={label('avatarEditor.preview', '形象预览')}>
            {renderPreview({ selection: selection ?? null, direction, ready })}
          </div>
          <div className="aa-avatar-editor__directions" role="group" aria-label={label('avatarEditor.directions', '预览方向')}>
            {AVATAR_EDITOR_DIRECTIONS.map((item) => (
              <Button
                key={item}
                ref={(node) => {
                  if (node) directionRefs.current.set(item, node);
                  else directionRefs.current.delete(item);
                }}
                size="sm"
                variant={direction === item ? 'primary' : 'default'}
                aria-pressed={direction === item}
                aria-label={`${DIRECTION_LABELS[item]} · ${item}`}
                title={`${DIRECTION_LABELS[item]}（${item}）`}
                onKeyDown={handleDirectionKey}
                onClick={() => setDirection(item)}
              >
                {item}
              </Button>
            ))}
          </div>
        </div>

        <div className="aa-avatar-editor__panel">
          <nav className="aa-avatar-editor__categories" role="tablist" aria-label={label('avatarEditor.categories', '分类')}>
            {categories.map((category) => (
              <button
                key={category.id}
                type="button"
                role="tab"
                className="aa-avatar-editor__category"
                aria-selected={category.id === activeCategory?.id}
                disabled={!ready}
                onClick={() => {
                  setCategoryId(category.id);
                  setSlotId(category.slots[0]?.id);
                }}
              >
                <CategoryIcon id={category.id} />
                <span className="aa-avatar-editor__category-label">{category.label}</span>
                <span className="aa-avatar-editor__category-meta">
                  {category.id === ACTIONS_CATEGORY ? model.actions.length : category.slots.length}
                </span>
              </button>
            ))}
          </nav>

          <div className="aa-avatar-editor__body" role="tabpanel">
            {activeIsActions ? (
              <>
                <div className="aa-avatar-editor__styles" role="group" aria-label={label('avatarEditor.actions', '动作')}>
                  {model.actions.map((action) => (
                    <button
                      key={actionIdentity(action)}
                      type="button"
                      className="aa-avatar-editor__style-card"
                      aria-pressed={action.id === selectedActionId}
                      disabled={!ready || !action.installed}
                      onClick={() => commit(selectAvatarAction(value, model, action.id))}
                    >
                      <span className="aa-avatar-editor__style-name">{action.name}</span>
                      {!action.installed && <span className="aa-avatar-editor__style-meta">{label('avatarEditor.installRequired', '需要安装')}</span>}
                    </button>
                  ))}
                  {model.actions.length === 0 && <p className="aa-avatar-editor__empty">{label('avatarEditor.noActions', '没有可用动作。')}</p>}
                </div>
                <div className="aa-avatar-editor__row">
                  <Button size="sm" disabled={!ready || !selection?.action} onClick={() => commit(selectAvatarAction(value, model, undefined))}>
                    {label('avatarEditor.defaultAction', '默认动作')}
                  </Button>
                  {installAction && onInstall && (
                    <Button size="sm" onClick={() => requestInstall(undefined, installAction)}>
                      {label('avatarEditor.install', '安装所需内容')}
                    </Button>
                  )}
                </div>
              </>
            ) : (
              <>
                {activeCategory && activeCategory.slots.length > 1 && (
                  <div className="aa-avatar-editor__parts" role="group" aria-label={label('avatarEditor.slots', '部位')}>
                    {activeCategory.slots.map((slot) => (
                      <button
                        key={slot.id}
                        type="button"
                        className="aa-avatar-editor__part"
                        aria-pressed={slot.id === activeSlot?.id}
                        disabled={!ready}
                        onClick={() => setSlotId(slot.id)}
                      >
                        {slot.label}
                      </button>
                    ))}
                  </div>
                )}

                <div className="aa-avatar-editor__styles" role="group" aria-label={label('avatarEditor.styles', '款式')}>
                  {slotStyles.map((style) => (
                    <button
                      key={styleIdentity(style)}
                      type="button"
                      className="aa-avatar-editor__style-card"
                      aria-pressed={style.id === selectedStyle?.id}
                      disabled={!ready || !style.installed}
                      title={style.installed ? style.name : `${style.name} · ${label('avatarEditor.installRequired', '需要安装')}`}
                      onClick={() => commit(selectAvatarStyle(value, model, style.id))}
                    >
                      {style.colorSet && (
                        <span
                          className="aa-avatar-editor__style-swatch"
                          style={{
                            background: style.colorSet.t === 0 || style.colorSet.t === 3
                              ? `linear-gradient(135deg, ${style.colorSet.p} 50%, ${style.colorSet.s} 50%)`
                              : style.colorSet.p,
                          }}
                          aria-hidden="true"
                        />
                      )}
                      <span className="aa-avatar-editor__style-name">{style.name}</span>
                      <span className="aa-avatar-editor__style-meta">
                        {style.linked ? label('avatarEditor.linked', '联动') : label('avatarEditor.single', '单件')}
                        {!style.installed ? ` · ${label('avatarEditor.installRequired', '需要安装')}` : ''}
                      </span>
                    </button>
                  ))}
                  {slotStyles.length === 0 && <p className="aa-avatar-editor__empty">{label('avatarEditor.noStyles', '没有可用款式。')}</p>}
                </div>

                <div className="aa-avatar-editor__row">
                  {selectedStyle && (
                    <Button size="sm" disabled={!ready} onClick={() => commit(removeAvatarStyle(value, model, selectedStyle.groupId))}>
                      {label('avatarEditor.removeStyle', '移除款式')}
                    </Button>
                  )}
                  {installStyle && onInstall && (
                    <Button size="sm" onClick={() => requestInstall(installStyle, undefined)}>
                      {label('avatarEditor.install', '安装所需内容')}
                    </Button>
                  )}
                </div>

                {colorFields.length > 0 ? (
                  <div className="aa-avatar-editor__color-block">
                    <h3 className="aa-avatar-editor__section-title">{label('avatarEditor.colors', '颜色')}</h3>
                    {activeCategory?.id === 'skin' && (
                      <p className="aa-avatar-editor__skin-note">
                        {label('avatarEditor.skinCoverage', `肤色作用于：${AVATAR_EDITOR_SKIN_COVERAGE.join('、')}`)}
                      </p>
                    )}
                    <div className="aa-avatar-editor__colors">
                      {colorFields.map((field) => {
                        const id = `${field.key}\0${field.channel}`;
                        const overrides = field.channel === 'primary' ? selection?.colors : selection?.secondaryColors;
                        return (
                          <ColorField
                            key={id}
                            field={field}
                            value={overrides?.[field.key]}
                            defaultValue={colorDefaults.get(id)}
                            dualColor={dualColorKeys.has(field.key)}
                            palette={avatarEditorColorPalette(field.key, model.dyePalette)}
                            disabled={!ready}
                            onSelect={(color) => commit(setAvatarColorChannel(value, model, field, color))}
                            onReset={() => commit(resetAvatarColorChannel(value, model, field))}
                          />
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <p className="aa-avatar-editor__empty">{label('avatarEditor.noColors', '选择款式后可编辑颜色。')}</p>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      {actionErrors.length > 0 && (
        <div className="aa-avatar-editor__alert" role="alert">
          <strong>{label('avatarEditor.changeRejected', '更改未应用')}</strong>
          <ul>{actionErrors.map((error) => <li key={error}>{error}</li>)}</ul>
        </div>
      )}
      {!ready && readiness.errors.length > 0 && (
        <details className="aa-avatar-editor__diagnostics">
          <summary>{label('avatarEditor.validationErrors', '查看校验错误')}</summary>
          <ul>{readiness.errors.map((error) => <li key={error}>{error}</li>)}</ul>
        </details>
      )}
      {model.errors.length > 0 && (
        <details className="aa-avatar-editor__diagnostics">
          <summary>{label('avatarEditor.catalogErrors', '目录包含无效条目')}</summary>
          <ul>{model.errors.map((error) => <li key={error}>{error}</li>)}</ul>
        </details>
      )}

      <footer className="aa-avatar-editor__footer">
        <Button variant="primary" disabled={!ready} onClick={save}>{label('avatarEditor.save', '保存形象')}</Button>
      </footer>
    </section>
  );
}
