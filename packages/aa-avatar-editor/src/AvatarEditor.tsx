import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Button, Popover, PopoverContent, PopoverTrigger, label } from '@ai00-x/design-system';
import { stableAssetKey, stablePackKey, validateAvatarSelection } from 'aa-avatar-contracts';
import type { AvatarSelection, ClipDirection } from 'aa-avatar-contracts';
import {
  AVATAR_EDITOR_DIRECTIONS,
  AVATAR_EDITOR_SKIN_SLOT,
  AVATAR_EDITOR_COLOR_PALETTES,
  avatarEditorColorFieldsForSlot,
  avatarEditorColorPalette,
  avatarEditorSkinColor,
  createSaveModel,
  directionForPreviewKey,
  getAvatarSaveReadiness,
  removeAvatarStyle,
  resetAvatarColorChannel,
  resetAvatarSkinColor,
  selectAvatarAction,
  selectAvatarStyle,
  setAvatarColorChannel,
  setAvatarSkinColor,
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
  /** Optional content above the preview inside the preview column (e.g. a nickname field). */
  previewHeader?: ReactNode;
}

const ACTIONS_CATEGORY = '__actions__';
const SLOT_GLYPHS = new Set(['Head', 'Eyes', 'Mouth', 'Hair', 'FacialHair', 'Blush']);
/** Bundled default-look shorts are authored yellow/blue; the product default is white. */
const DEFAULT_BOTTOM_STYLE = 'Shorts_Baggy';
const WHITE = '#FFFFFF';
/** Required slots whose leading card restores the rig default instead of removing the part. */
const RESTORE_DEFAULT_SLOTS = new Set(['Head', 'Eyes', 'Mouth']);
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
      case 'appearance':
        return (
          <>
            <circle cx="12" cy="12" r="9" />
            <path d="M8.5 14.5s1.3 2 3.5 2 3.5-2 3.5-2" />
            <path d="M9 9.5h.01M15 9.5h.01" />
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

/** Picker-row glyph per appearance slot; thumbnails stay for slots without a glyph. */
function SlotGlyph({ slot }: { slot: string }) {
  const shape = (() => {
    switch (slot) {
      case 'Head':
        return (
          <>
            <path d="M12 3c4.4 0 7 3.2 7 7.6 0 4.9-3.1 9.4-7 9.4s-7-4.5-7-9.4C5 6.2 7.6 3 12 3Z" />
            <path d="M9.2 10.2h.01M14.8 10.2h.01" />
          </>
        );
      case 'Eyes':
        return (
          <>
            <path d="M2.5 12S6 6.8 12 6.8 21.5 12 21.5 12 18 17.2 12 17.2 2.5 12 2.5 12Z" />
            <circle cx="12" cy="12" r="2.6" />
          </>
        );
      case 'Mouth':
        return (
          <>
            <path d="M3.5 11.5c2.4-1.9 5.4-2.9 8.5-2.9s6.1 1 8.5 2.9c-2.4 3.5-5.4 5.2-8.5 5.2s-6.1-1.7-8.5-5.2Z" />
            <path d="M7.5 11.5c1.4.9 2.9 1.4 4.5 1.4s3.1-.5 4.5-1.4" />
          </>
        );
      case 'Hair':
        return (
          <>
            <path d="M4 4v5.5A2.5 2.5 0 0 0 6.5 12h11a2.5 2.5 0 0 0 2.5-2.5V4" />
            <path d="M7 12v8M10.5 12v8M14 12v5M17.5 12v8" />
          </>
        );
      case 'FacialHair':
        return (
          <path d="M4 14.2c0-1.9 1.7-3 3.5-2.2 1.4.6 2.5 1.7 4.5 1.7s3.1-1.1 4.5-1.7c1.8-.8 3.5.3 3.5 2.2 0 2.8-2.2 4.4-4.3 3.6-1.5-.6-2.4-1.6-3.7-1.6s-2.2 1-3.7 1.6C6.2 18.6 4 17 4 14.2Z" />
        );
      case 'Blush':
        return (
          <>
            <circle cx="12" cy="12" r="9" />
            <circle cx="8" cy="13.5" r="1.6" />
            <circle cx="16" cy="13.5" r="1.6" />
          </>
        );
      default:
        return undefined;
    }
  })();
  if (!shape) return null;
  return (
    <svg
      className="aa-avatar-editor__part-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {shape}
    </svg>
  );
}

interface HsvColor {
  h: number;
  s: number;
  v: number;
}

function hexToHsv(hex: string): HsvColor {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return { h: 0, s: 0, v: 1 };
  const value = Number.parseInt(match[1], 16);
  const r = ((value >> 16) & 0xff) / 255;
  const g = ((value >> 8) & 0xff) / 255;
  const b = (value & 0xff) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  let h = 0;
  if (delta !== 0) {
    if (max === r) h = ((g - b) / delta) % 6;
    else if (max === g) h = (b - r) / delta + 2;
    else h = (r - g) / delta + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: max === 0 ? 0 : delta / max, v: max };
}

function hsvToHex({ h, s, v }: HsvColor): string {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  const [r, g, b] = h < 60 ? [c, x, 0]
    : h < 120 ? [x, c, 0]
      : h < 180 ? [0, c, x]
        : h < 240 ? [0, x, c]
          : h < 300 ? [x, 0, c]
            : [c, 0, x];
  const channel = (value: number) => Math.round((value + m) * 255).toString(16).padStart(2, '0').toUpperCase();
  return `#${channel(r)}${channel(g)}${channel(b)}`;
}

function ColorField({ field, value, dualColor, palette, disabled, bare = false, allowCustom = false, slotLabel, onSelect, onReset }: {
  field: AvatarEditorColorField;
  value?: string;
  dualColor: boolean;
  palette: readonly string[];
  disabled: boolean;
  bare?: boolean;
  /** Non-skin channels additionally accept an arbitrary colour from a popover picker. */
  allowCustom?: boolean;
  /** Authored Chinese slot name shown when several channels share one row. */
  slotLabel?: string;
  onSelect: (color: string) => void;
  onReset: () => void;
}) {
  const colorKey = field.key;
  // Previously stored custom colors remain visible and selectable, but new
  // colors can only be chosen from the authored button palette.
  const colors = value && !palette.includes(value) ? [value, ...palette] : palette;
  const [pickerOpen, setPickerOpen] = useState(false);
  const [customColor, setCustomColor] = useState((value ?? palette[0] ?? '#FFFFFF').toUpperCase());
  const [hsv, setHsv] = useState<HsvColor>(() => hexToHsv(customColor));
  const svRef = useRef<HTMLDivElement>(null);
  const hueRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!pickerOpen) return;
    const next = (value ?? palette[0] ?? '#FFFFFF').toUpperCase();
    setCustomColor(next);
    setHsv(hexToHsv(next));
  }, [pickerOpen, value, palette]);
  const applyHsv = (next: HsvColor) => {
    const hex = hsvToHex(next);
    setHsv(next);
    setCustomColor(hex);
    onSelect(hex);
  };
  const updateSv = (clientX: number, clientY: number) => {
    const rect = svRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return;
    const s = Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1);
    const v = 1 - Math.min(Math.max((clientY - rect.top) / rect.height, 0), 1);
    applyHsv({ ...hsv, s, v });
  };
  const updateHue = (clientX: number) => {
    const rect = hueRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return;
    const h = Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1) * 360;
    applyHsv({ ...hsv, h });
  };
  const baseLabel = colorKey === 'Arm' ? label('avatarEditor.skinColor', '肤色') : slotLabel ?? colorKey;
  const channelLabel = field.channel === 'secondary'
    ? label('avatarEditor.secondaryColor', '第二色')
    : dualColor ? label('avatarEditor.primaryColor', '第一色') : undefined;
  const displayLabel = channelLabel ?? baseLabel;
  return (
    <fieldset className="aa-avatar-editor__field" disabled={disabled} aria-label={displayLabel}>
      {!bare && <legend className="aa-avatar-editor__field-label" title={colorKey === 'Arm' ? '肤色 · Arm' : colorKey}>{displayLabel}</legend>}
      <div className="aa-avatar-editor__swatches" role="group" aria-label={`${displayLabel} · ${label('avatarEditor.presetColors', '预设颜色')}`}>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="aa-avatar-editor__swatch aa-avatar-editor__swatch--default"
          aria-label={`${displayLabel} · ${label('avatarEditor.defaultColor', '默认颜色')}`}
          title={label('avatarEditor.defaultColor', '默认颜色')}
          aria-pressed={value === undefined}
          onClick={onReset}
        >
          <svg className="aa-avatar-editor__swatch-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 12a9 9 0 1 0 3-6.7" />
            <path d="M3 4v5h5" />
          </svg>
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
        {allowCustom && (
          <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="aa-avatar-editor__swatch aa-avatar-editor__swatch--custom"
                aria-label={`${displayLabel} · ${label('avatarEditor.customColor', '自定义颜色')}`}
                title={label('avatarEditor.customColor', '自定义颜色')}
                aria-pressed={!!value && !palette.includes(value)}
                disabled={disabled}
              >
                <span className="aa-avatar-editor__swatch-color aa-avatar-editor__swatch-color--custom" aria-hidden="true" />
              </Button>
            </PopoverTrigger>
            <PopoverContent className="aa-avatar-editor__color-popover" side="bottom" align="start">
              <p className="aa-avatar-editor__custom-color-title">{label('avatarEditor.customColor', '自定义颜色')}</p>
              <div
                ref={svRef}
                className="aa-avatar-editor__sv"
                aria-label={`${displayLabel} · ${label('avatarEditor.customColor', '自定义颜色')}`}
                style={{
                  background: `linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, hsl(${hsv.h} 100% 50%))`,
                }}
                onPointerDown={event => {
                  event.currentTarget.setPointerCapture(event.pointerId);
                  updateSv(event.clientX, event.clientY);
                }}
                onPointerMove={event => {
                  if (event.buttons === 0) return;
                  updateSv(event.clientX, event.clientY);
                }}
              >
                <span
                  className="aa-avatar-editor__sv-thumb"
                  style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%` }}
                  aria-hidden="true"
                />
              </div>
              <div
                ref={hueRef}
                className="aa-avatar-editor__hue"
                aria-label={label('avatarEditor.hue', '色相')}
                onPointerDown={event => {
                  event.currentTarget.setPointerCapture(event.pointerId);
                  updateHue(event.clientX);
                }}
                onPointerMove={event => {
                  if (event.buttons === 0) return;
                  updateHue(event.clientX);
                }}
              >
                <span
                  className="aa-avatar-editor__hue-thumb"
                  style={{ left: `${(hsv.h / 360) * 100}%`, backgroundColor: `hsl(${hsv.h} 100% 50%)` }}
                  aria-hidden="true"
                />
              </div>
              <div className="aa-avatar-editor__hex-row">
                <span className="aa-avatar-editor__hex-preview" style={{ backgroundColor: customColor }} aria-hidden="true" />
                <input
                  type="text"
                  className="aa-avatar-editor__hex-input"
                  aria-label={`${displayLabel} · ${label('avatarEditor.hexValue', 'HEX')}`}
                  value={customColor}
                  maxLength={7}
                  spellCheck={false}
                  disabled={disabled}
                  onChange={event => {
                    const next = event.target.value.toUpperCase();
                    setCustomColor(next);
                    if (/^#[0-9A-F]{6}$/.test(next)) {
                      setHsv(hexToHsv(next));
                      onSelect(next);
                    }
                  }}
                  onBlur={() => setCustomColor(hsvToHex(hsv))}
                />
              </div>
            </PopoverContent>
          </Popover>
        )}
      </div>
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
  previewHeader,
  showActions = true,
  hiddenGroups,
  compact = false,
}: AvatarEditorProps) {
  const model = useMemo(() => createSaveModel(catalog), [catalog]);
  const contract = validateAvatarSelection(value);
  // One canonical face: the rig default. Records that pinned a face variant are
  // previewed, edited and re-saved without the override. The bundled default
  // shorts are painted white unless the record already carries bottom colors.
  const effectiveValue = (() => {
    if (!contract.ok) return value;
    let next = contract.value;
    let changed = false;
    if (next.slots.Head !== undefined) {
      const slots = { ...next.slots };
      delete slots.Head;
      next = { ...next, slots };
      changed = true;
    }
    const bottomAsset = next.slots.Bottom;
    const bottomStyle = bottomAsset
      ? model.styles.find(style => style.slot === 'Bottom' && style.id === stableAssetKey(bottomAsset))
      : undefined;
    if (bottomStyle?.sourceStyle === DEFAULT_BOTTOM_STYLE &&
        next.colors.Bottom === undefined && next.secondaryColors?.Bottom === undefined) {
      next = {
        ...next,
        colors: { ...next.colors, Bottom: WHITE },
        secondaryColors: { ...next.secondaryColors, Bottom: WHITE },
      };
      changed = true;
    }
    return changed ? next : value;
  })();
  const effectiveContract = validateAvatarSelection(effectiveValue);
  const readiness = getAvatarSaveReadiness(effectiveValue, model);
  const ready = effectiveContract.ok && readiness.ready;
  const selection = ready && effectiveContract.ok ? effectiveContract.value : undefined;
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
  const activeIsSkin = activeSlot?.id === AVATAR_EDITOR_SKIN_SLOT;
  const slotStyles = useMemo(
    () => (activeIsSkin ? [] : model.styles.filter((style) => style.slot === activeSlot?.id)),
    [model.styles, activeSlot, activeIsSkin],
  );
  const selectedSlotAsset = activeSlot && selection ? selection.slots[activeSlot.id] : undefined;
  const selectedStyle = selectedSlotAsset && activeSlot
    ? slotStyles.find((style) => stableAssetKey(selectedSlotAsset) === style.id)
    : undefined;
  // Every appearance slot exposes reset as its first card; the rig defaults
  // fill Head/Eyes/Mouth when their optional override is cleared.
  const clearableSlot = !!activeSlot && !activeIsSkin;
  const restoresDefault = !!activeSlot && RESTORE_DEFAULT_SLOTS.has(activeSlot.id);
  const slotCleared = clearableSlot && !selectedSlotAsset;
  const installStyle = slotStyles.find((style) => !style.installed);
  const installAction = model.actions.find((action) => !action.installed);
  const selectedActionId = selection?.action ? stablePackKey(selection.action) : undefined;
  const thumbnails = catalog.thumbnails;
  const defaultSkin = avatarEditorSkinColor(selection) ?? AVATAR_EDITOR_COLOR_PALETTES.skin[0];
  const slotSelections = useMemo(() => {
    const map = new Map<string, AvatarEditorStyleOption>();
    if (!selection) return map;
    for (const style of model.styles) {
      const asset = selection.slots[style.slot];
      if (asset && stableAssetKey(asset) === style.id) map.set(style.slot, style);
    }
    return map;
  }, [selection, model.styles]);

  // Only the active part exposes its palette; a part without a selected style
  // (e.g. beard "无") still shows its authored dye channel. Skin is a single
  // global channel rendered beside the preview.
  const activeSlotDye = activeSlot ? catalog.slots?.[activeSlot.id]?.dye : undefined;
  const colorFields = useMemo(
    () => (activeCategory && !activeIsActions && activeSlot && activeSlotDye !== 'skin'
      ? avatarEditorColorFieldsForSlot(selection, model.styles, activeSlot.id, activeSlotDye)
      : []),
    [selection, model.styles, activeCategory, activeSlot, activeIsActions, activeSlotDye],
  );
  const dualColorKeys = useMemo(
    () => new Set(colorFields.filter(field => field.channel === 'secondary').map(field => field.key)),
    [colorFields],
  );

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
    if (!ready || !effectiveContract.ok) return;
    const latest = getAvatarSaveReadiness(effectiveValue, model);
    if (latest.ready && effectiveContract.ok) onSave(effectiveContract.value);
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
          {previewHeader && <div className="aa-avatar-editor__preview-header">{previewHeader}</div>}
          <div className="aa-avatar-editor__stage">
            <div className="aa-avatar-editor__viewport" role="region" aria-label={label('avatarEditor.preview', '形象预览')}>
              {renderPreview({ selection: selection ?? null, direction, ready })}
            </div>
            <div className="aa-avatar-editor__skin">
              <ColorField
                field={{ key: 'Arm', channel: 'primary' }}
                value={avatarEditorSkinColor(selection)}
                dualColor={false}
                palette={avatarEditorColorPalette('Arm', model.dyePalette)}
                disabled={!ready}
                bare
                onSelect={(color) => commit(setAvatarSkinColor(effectiveValue, model, color))}
                onReset={() => commit(resetAvatarSkinColor(effectiveValue, model))}
              />
            </div>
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
          {categories.length > 1 ? (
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
          ) : null}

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
                      onClick={() => commit(selectAvatarAction(effectiveValue, model, action.id))}
                    >
                      <span className="aa-avatar-editor__style-name">{action.name}</span>
                      {!action.installed && <span className="aa-avatar-editor__style-meta">{label('avatarEditor.installRequired', '需要安装')}</span>}
                    </button>
                  ))}
                  {model.actions.length === 0 && <p className="aa-avatar-editor__empty">{label('avatarEditor.noActions', '没有可用动作。')}</p>}
                </div>
                <div className="aa-avatar-editor__row">
                  <Button size="sm" disabled={!ready || !selection?.action} onClick={() => commit(selectAvatarAction(effectiveValue, model, undefined))}>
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
                    {activeCategory.slots.map((slot) => {
                      const slotStyle = slotSelections.get(slot.id) ?? model.styles.find((style) => style.slot === slot.id);
                      const thumb = slotStyle ? thumbnails?.[slotStyle.id] : undefined;
                      const isSkinSlot = slot.id === AVATAR_EDITOR_SKIN_SLOT;
                      const skinDye = catalog.slots?.[slot.id]?.dye === 'skin';
                      return (
                        <button
                          key={slot.id}
                          type="button"
                          className="aa-avatar-editor__part"
                          aria-pressed={slot.id === activeSlot?.id}
                          disabled={!ready}
                          onClick={() => setSlotId(slot.id)}
                        >
                          <span
                            className={`aa-avatar-editor__part-preview${skinDye ? ' aa-avatar-editor__part-preview--skin' : ''}`}
                            style={skinDye && !isSkinSlot ? { backgroundColor: defaultSkin } : undefined}
                            aria-hidden="true"
                          >
                            {isSkinSlot ? (
                              <span className="aa-avatar-editor__part-swatch" style={{ backgroundColor: defaultSkin }} />
                            ) : SLOT_GLYPHS.has(slot.id) ? (
                              <SlotGlyph slot={slot.id} />
                            ) : thumb ? (
                              <img
                                className={`aa-avatar-editor__part-thumb${skinDye ? ' aa-avatar-editor__part-thumb--skin' : ''}`}
                                src={thumb}
                                alt=""
                                loading="lazy"
                              />
                            ) : null}
                          </span>
                          <span className="aa-avatar-editor__part-label">{slot.label}</span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {colorFields.length > 0 && (
                  <div className="aa-avatar-editor__color-block">
                    <div className="aa-avatar-editor__colors">
                      {colorFields.map((field) => {
                        const id = `${field.key}\0${field.channel}`;
                        const overrides = field.channel === 'primary' ? selection?.colors : selection?.secondaryColors;
                        return (
                          <ColorField
                            key={id}
                            field={field}
                            slotLabel={catalog.slots?.[field.key]?.label}
                            value={overrides?.[field.key]}
                            dualColor={dualColorKeys.has(field.key)}
                            palette={avatarEditorColorPalette(field.key, model.dyePalette)}
                            disabled={!ready}
                            allowCustom
                            onSelect={(color) => commit(setAvatarColorChannel(effectiveValue, model, field, color))}
                            onReset={() => commit(resetAvatarColorChannel(effectiveValue, model, field))}
                          />
                        );
                      })}
                    </div>
                  </div>
                )}

                {!activeIsSkin && (
                  <>
                    {/* Remount per part so a new grid never inherits the previous scroll. */}
                    <div key={activeSlot?.id} className="aa-avatar-editor__styles" role="group" aria-label={label('avatarEditor.styles', '款式')}>
                      {clearableSlot && (
                        <button
                          type="button"
                          className="aa-avatar-editor__style-card"
                          aria-pressed={slotCleared}
                          disabled={!ready || slotCleared}
                          title={restoresDefault
                            ? label('avatarEditor.restoreDefault', '恢复默认')
                            : label('avatarEditor.clearStyle', '清除')}
                          onClick={() => {
                            if (selectedStyle) commit(removeAvatarStyle(effectiveValue, model, selectedStyle.groupId));
                          }}
                        >
                          <span className="aa-avatar-editor__style-thumb aa-avatar-editor__style-thumb--clear" aria-hidden="true">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round">
                              {restoresDefault ? (
                                <>
                                  <path d="M4.5 5.5v5h5" />
                                  <path d="M5.2 14.5a7 7 0 1 0 1.1-6.6L4.5 10.5" />
                                </>
                              ) : (
                                <>
                                  <circle cx="12" cy="12" r="9" />
                                  <path d="m5.6 5.6 12.8 12.8" />
                                </>
                              )}
                            </svg>
                          </span>
                          <span className="aa-avatar-editor__style-name">
                            {restoresDefault ? label('avatarEditor.restoreDefault', '恢复默认') : label('avatarEditor.none', '无')}
                          </span>
                        </button>
                      )}
                      {slotStyles.map((style) => (
                        <button
                          key={styleIdentity(style)}
                          type="button"
                          className="aa-avatar-editor__style-card"
                          aria-pressed={style.id === selectedStyle?.id}
                          disabled={!ready || !style.installed}
                          title={style.installed ? style.name : `${style.name} · ${label('avatarEditor.installRequired', '需要安装')}`}
                          onClick={() => commit(selectAvatarStyle(effectiveValue, model, style.id))}
                        >
                          {thumbnails?.[style.id] ? (
                            <img
                              className={`aa-avatar-editor__style-thumb${catalog.slots?.[style.slot]?.dye === 'skin' ? ' aa-avatar-editor__style-thumb--skin' : ''}`}
                              src={thumbnails[style.id]}
                              alt=""
                              loading="lazy"
                            />
                          ) : style.colorSet ? (
                            <span
                              className="aa-avatar-editor__style-swatch"
                              style={{
                                background: style.colorSet.t === 0 || style.colorSet.t === 3
                                  ? `linear-gradient(135deg, ${style.colorSet.p} 50%, ${style.colorSet.s} 50%)`
                                  : style.colorSet.p,
                              }}
                              aria-hidden="true"
                            />
                          ) : null}
                          <span className="aa-avatar-editor__style-name">{style.name}</span>
                          {!style.installed && (
                            <span className="aa-avatar-editor__style-meta">{label('avatarEditor.installRequired', '需要安装')}</span>
                          )}
                        </button>
                      ))}
                      {slotStyles.length === 0 && <p className="aa-avatar-editor__empty">{label('avatarEditor.noStyles', '没有可用款式。')}</p>}
                    </div>

                    {installStyle && onInstall && (
                      <div className="aa-avatar-editor__row">
                        <Button size="sm" onClick={() => requestInstall(installStyle, undefined)}>
                          {label('avatarEditor.install', '安装所需内容')}
                        </Button>
                      </div>
                    )}
                  </>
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
