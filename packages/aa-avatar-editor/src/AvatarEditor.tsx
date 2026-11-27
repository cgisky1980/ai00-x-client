import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Button, label } from '@ai00-x/design-system';
import { stableAssetKey, stablePackKey, validateAvatarSelection } from 'aa-avatar-contracts';
import type { AvatarSelection, ClipDirection } from 'aa-avatar-contracts';
import {
  AVATAR_EDITOR_DIRECTIONS,
  avatarEditorColorFields,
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
  AvatarEditorColorField,
  AvatarEditorInstallRequest,
  AvatarEditorStyleOption,
  AvatarPreviewProps,
} from './types';
import { WindowList } from './WindowList';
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
  /** Fits the editor into the loader's fixed setup region with internal scrolling. */
  compact?: boolean;
  /** The host owns Pixi/canvas lifecycle and renders the controlled preview. */
  renderPreview: (props: AvatarPreviewProps) => ReactNode;
}

const styleIdentity = (style: AvatarEditorStyleOption) => style.id;
const actionIdentity = (action: AvatarEditorActionOption) => action.id;
const slotIdentity = (slot: string) => slot;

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
        {colors.map((color) => (
          <Button
            key={color}
            type="button"
            size="icon"
            variant="ghost"
            className="aa-avatar-editor__swatch"
            aria-label={`${displayLabel} · ${color}`}
            aria-pressed={value === color}
            title={color}
            onClick={() => onSelect(color)}
          >
            <span className="aa-avatar-editor__swatch-color" style={{ backgroundColor: color }} aria-hidden="true" />
          </Button>
        ))}
      </div>
      <span id={id} className="aa-avatar-editor__field-value">{value ?? defaultValue ?? label('avatarEditor.sourceColor', '源图配色')}</span>
    </fieldset>
  );
}

/** Controlled avatar editor. Catalog/outfit rules stay in logic.ts; rendering stays here. */
export function AvatarEditor({ value, catalog, onChange, onSave, onInstall, renderPreview, showActions = true, compact = false }: AvatarEditorProps) {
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

  const activeCategory = model.categories.find((category) => category.id === categoryId) ?? model.categories[0];
  const activeSlot = activeCategory?.slotIds.find((slot) => slot === slotId) ?? activeCategory?.slotIds[0];
  const slotStyles = useMemo(
    () => model.styles.filter((style) => style.slot === activeSlot),
    [model.styles, activeSlot],
  );
  const selectedStyle = selection && activeSlot
    ? slotStyles.find((style) => stableAssetKey(selection.slots[activeSlot]) === style.id)
    : undefined;
  const installStyle = slotStyles.find((style) => !style.installed);
  const installAction = model.actions.find((action) => !action.installed);
  const selectedActionId = selection?.action ? stablePackKey(selection.action) : undefined;

  const colorFields = useMemo(
    () => avatarEditorColorFields(selection, model.styles),
    [selection, model.styles],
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
                onKeyDown={handleDirectionKey}
                onClick={() => setDirection(item)}
              >
                {item}
              </Button>
            ))}
          </div>
        </div>

        <div className="aa-avatar-editor__controls">
          <nav className="aa-avatar-editor__categories" aria-label={label('avatarEditor.categories', '分类')}>
            {model.categories.map((category) => (
              <Button
                key={category.id}
                size="sm"
                variant={category.id === activeCategory?.id ? 'primary' : 'ghost'}
                aria-pressed={category.id === activeCategory?.id}
                disabled={!ready}
                onClick={() => {
                  setCategoryId(category.id);
                  setSlotId(category.slotIds[0]);
                }}
              >
                {category.id}
              </Button>
            ))}
          </nav>

          <div className="aa-avatar-editor__section">
            <h3>{label('avatarEditor.slots', '部位')}</h3>
            <WindowList
              items={activeCategory?.slotIds ?? []}
              itemId={slotIdentity}
              selectedId={activeSlot}
              disabled={!ready}
              label={label('avatarEditor.slots', '部位')}
              emptyMessage={label('avatarEditor.noSlots', '没有可用部位。')}
              renderItem={(slot) => <span className="aa-avatar-editor__data">{slot}</span>}
              onSelect={setSlotId}
            />
          </div>

          <div className="aa-avatar-editor__section">
            <h3>{label('avatarEditor.styles', '款式')}</h3>
            <WindowList
              items={slotStyles}
              itemId={styleIdentity}
              selectedId={selectedStyle?.id}
              disabled={!ready}
              itemDisabled={(style) => !style.installed}
              label={label('avatarEditor.styles', '款式')}
              emptyMessage={label('avatarEditor.noStyles', '没有可用款式。')}
              renderItem={(style) => (
                <span className="aa-avatar-editor__option-content">
                  <span className="aa-avatar-editor__option-name">{style.name}</span>
                  <span className="aa-avatar-editor__option-meta">
                    {style.linked ? label('avatarEditor.linked', '联动') : label('avatarEditor.single', '单件')}
                    {!style.installed ? ` · ${label('avatarEditor.installRequired', '需要安装')}` : ''}
                  </span>
                </span>
              )}
              onSelect={(style) => commit(selectAvatarStyle(value, model, style.id))}
            />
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
          </div>

          {showActions && (
            <div className="aa-avatar-editor__section">
              <h3>{label('avatarEditor.actions', '动作')}</h3>
              <WindowList
                items={model.actions}
                itemId={actionIdentity}
                selectedId={selectedActionId}
                disabled={!ready}
                itemDisabled={(action) => !action.installed}
                label={label('avatarEditor.actions', '动作')}
                emptyMessage={label('avatarEditor.noActions', '没有可用动作。')}
                renderItem={(action) => (
                  <span className="aa-avatar-editor__option-content">
                    <span className="aa-avatar-editor__option-name">{action.name}</span>
                    {!action.installed && <span className="aa-avatar-editor__option-meta">{label('avatarEditor.installRequired', '需要安装')}</span>}
                  </span>
                )}
                onSelect={(action) => commit(selectAvatarAction(value, model, action.id))}
              />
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
            </div>
          )}

          <div className="aa-avatar-editor__section">
            <h3>{label('avatarEditor.colors', '颜色')}</h3>
            {colorFields.length === 0 && <p className="aa-avatar-editor__empty">{label('avatarEditor.noColors', '选择款式后可编辑颜色。')}</p>}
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
