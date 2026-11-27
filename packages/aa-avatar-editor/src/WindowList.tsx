import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Button, label } from '@ai00-x/design-system';
import { avatarWindowRange } from './windowing';

export interface WindowListProps<T> {
  items: readonly T[];
  itemId: (item: T) => string;
  selectedId?: string;
  disabled?: boolean;
  itemDisabled?: (item: T) => boolean;
  label: string;
  emptyMessage: string;
  renderItem: (item: T, selected: boolean) => ReactNode;
  onSelect: (item: T) => void;
}

/** Small measured row window with roving focus and full arrow/Home/End support. */
export function WindowList<T>({ items, itemId, selectedId, disabled, itemDisabled, label: ariaLabel, emptyMessage, renderItem, onSelect }: WindowListProps<T>) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const [viewport, setViewport] = useState({ height: 0, scrollTop: 0 });
  const [rowHeight, setRowHeight] = useState(0);
  const selectedIndex = Math.max(0, items.findIndex((item) => itemId(item) === selectedId));
  const [focusIndex, setFocusIndex] = useState(selectedIndex);

  useEffect(() => {
    setFocusIndex((current) => {
      if (items.length === 0) return 0;
      const currentId = items[current] ? itemId(items[current]) : undefined;
      const next = currentId === undefined ? -1 : items.findIndex((item) => itemId(item) === currentId);
      const candidate = next >= 0 && !itemDisabled?.(items[next]) ? next : selectedIndex;
      return candidate >= 0 && !itemDisabled?.(items[candidate])
        ? candidate
        : items.findIndex((item) => !itemDisabled?.(item));
    });
  }, [items, itemId, selectedIndex, itemDisabled]);

  useLayoutEffect(() => {
    const node = viewportRef.current;
    if (!node) return;
    const measure = () => setViewport((current) => ({ ...current, height: node.clientHeight }));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const range = avatarWindowRange(items.length, rowHeight, viewport.height, viewport.scrollTop, focusIndex);
    const first = items[range.start];
    const measured = first ? rowRefs.current.get(itemId(first))?.getBoundingClientRect().height : undefined;
    if (measured && measured !== rowHeight) setRowHeight(measured);
  }, [items, itemId, rowHeight, viewport.height, viewport.scrollTop, focusIndex]);

  const range = avatarWindowRange(items.length, rowHeight, viewport.height, viewport.scrollTop, focusIndex);
  const moveFocus = useCallback((index: number, step: -1 | 1) => {
    if (items.length === 0 || disabled) return;
    let next = Math.max(0, Math.min(items.length - 1, index));
    while (next >= 0 && next < items.length && itemDisabled?.(items[next])) next += step;
    if (next < 0 || next >= items.length) return;
    setFocusIndex(next);
    const id = itemId(items[next]);
    requestAnimationFrame(() => {
      const row = rowRefs.current.get(id);
      row?.focus();
      row?.scrollIntoView({ block: 'nearest' });
    });
  }, [items, itemId, disabled, itemDisabled]);

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let target: number | undefined;
    let step: -1 | 1 = 1;
    if (event.key === 'ArrowDown') target = index + 1;
    else if (event.key === 'ArrowUp') { target = index - 1; step = -1; }
    else if (event.key === 'Home') target = 0;
    else if (event.key === 'End') { target = items.length - 1; step = -1; }
    if (target === undefined) return;
    event.preventDefault();
    moveFocus(target, step);
  };

  if (items.length === 0) return <p className="aa-avatar-editor__empty">{emptyMessage}</p>;

  return (
    <div
      ref={viewportRef}
      className="aa-avatar-editor__window"
      role="listbox"
      aria-label={ariaLabel}
      aria-disabled={disabled || undefined}
      onScroll={(event) => setViewport({ height: event.currentTarget.clientHeight, scrollTop: event.currentTarget.scrollTop })}
    >
      <div style={{ height: range.top }} aria-hidden="true" />
      <div role="presentation">
        {items.slice(range.start, range.end).map((item, offset) => {
          const index = range.start + offset;
          const id = itemId(item);
          const selected = id === selectedId;
          const itemIsDisabled = disabled || itemDisabled?.(item) === true;
          return (
            <Button
              key={id}
              ref={(node) => {
                if (node) rowRefs.current.set(id, node);
                else rowRefs.current.delete(id);
              }}
              variant="ghost"
              size="sm"
              role="option"
              aria-selected={selected}
              aria-disabled={itemIsDisabled || undefined}
              disabled={itemIsDisabled}
              tabIndex={!itemIsDisabled && index === focusIndex ? 0 : -1}
              className="aa-avatar-editor__option"
              onFocus={() => setFocusIndex(index)}
              onKeyDown={(event) => handleKeyDown(event, index)}
              onClick={() => onSelect(item)}
            >
              {renderItem(item, selected)}
            </Button>
          );
        })}
      </div>
      <div style={{ height: range.bottom }} aria-hidden="true" />
      <span className="aa-avatar-editor__sr-only">
        {label('avatarEditor.windowCount', '已显示 {shown}，共 {total} 项')
          .replace('{shown}', String(range.end - range.start))
          .replace('{total}', String(items.length))}
      </span>
    </div>
  );
}
