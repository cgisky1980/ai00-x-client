import { useState, useRef, useEffect, useLayoutEffect } from "react"
import { createPortal } from "react-dom"
import { cn } from "@underlay/lib/utils"
import { Palette } from "lucide-react"

// 桌面背景预设，选中后以 hex 保存为用户自定义颜色。
const LIGHT_COLORS = [
  { value: "#f3ead7", label: "燕麦奶" },
  { value: "#e8d19d", label: "麦穗金" },
  { value: "#dfb69e", label: "杏陶" },
  { value: "#d7b5bd", label: "海棠粉" },
  { value: "#bdcba9", label: "嫩芽绿" },
  { value: "#a5c4bf", label: "雨后青" },
]
const DARK_COLORS = [
  { value: "#777463", label: "岩灰" },
  { value: "#596c52", label: "苔石绿" },
  { value: "#596a80", label: "暮空蓝" },
  { value: "#735d51", label: "湿陶土" },
  { value: "#45464c", label: "炭灰" },
  { value: "#594958", label: "暮紫" },
]
const PALETTE_ROWS = [LIGHT_COLORS, DARK_COLORS]

// 透明度范围
const OPACITY_MIN = 40
const OPACITY_MAX = 80
const OPACITY_DEFAULT = 60

const PANEL_WIDTH = 200
const PANEL_HEIGHT_ESTIMATE = 110 // 12 色面板 + 滑块

/** hex (#rrggbb) → rgba(r,g,b,a) */
function hexToRgb(hex: string) {
  if (!hex) return undefined
  const m = /^#([0-9a-f]{6})$/i.exec(hex)
  if (!m) return undefined
  const r = parseInt(m[1].slice(0, 2), 16)
  const g = parseInt(m[1].slice(2, 4), 16)
  const b = parseInt(m[1].slice(4, 6), 16)
  return [r, g, b]
}

function readableInk(rgb: number[]) {
  const [r, g, b] = rgb.map(channel => {
    const value = channel / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > Math.sqrt(0.0525) - 0.05 ? "dark" : "light"
}

interface ItemWrapperProps {
  /** 来自 GridItem.color 的颜色（hex；空字符串=清除颜色，undefined=未设置） */
  color?: string
  /** 当 color 未设置（undefined）时的回退颜色，例如 category.color */
  fallbackColor?: string
  /** 来自 GridItem.opacity 的不透明度 0-100（未设置=不应用背景色） */
  opacity?: number
  /** 颜色变化回调 */
  onColorChange?: (color: string) => void
  /** 透明度变化回调 */
  onOpacityChange?: (opacity: number) => void
  /** 是否禁用颜色按钮 */
  disableColorPicker?: boolean
  className?: string
  children: React.ReactNode
}

/**
 * 桌面网格元素的统一包裹器：
 * - 应用 GridItem.color + opacity 组合作为背景色
 * - 左上角 hover 显示颜色拾取按钮（点击展开预设色 + 透明度滑块）
 */
export function ItemWrapper({
  color,
  fallbackColor,
  opacity,
  onColorChange,
  onOpacityChange,
  disableColorPicker,
  className,
  children,
}: ItemWrapperProps) {
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [panelPos, setPanelPos] = useState<{ top: number, left: number } | null>(null)
  const paletteBtnRef = useRef<HTMLDivElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)

  // 打开面板时计算位置
  useLayoutEffect(() => {
    if (!paletteOpen) {
      setPanelPos(null)
      return
    }
    const btn = paletteBtnRef.current
    if (!btn) return
    const r = btn.getBoundingClientRect()
    let top = r.bottom + 4
    let left = r.left
    if (top + PANEL_HEIGHT_ESTIMATE > window.innerHeight) {
      top = r.top - PANEL_HEIGHT_ESTIMATE - 4
    }
    if (left + PANEL_WIDTH > window.innerWidth) {
      left = window.innerWidth - PANEL_WIDTH - 8
    }
    if (left < 8) left = 8
    setPanelPos({ top, left })
  }, [paletteOpen])

  // 点击外部关闭
  useEffect(() => {
    if (!paletteOpen) return
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      if (paletteBtnRef.current?.contains(t)) return
      if (panelRef.current?.contains(t)) return
      setPaletteOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPaletteOpen(false)
    }
    window.addEventListener("mousedown", onDown)
    window.addEventListener("keydown", onKey)
    return () => {
      window.removeEventListener("mousedown", onDown)
      window.removeEventListener("keydown", onKey)
    }
  }, [paletteOpen])

  // 背景色计算：
  // - color === "" → 清除颜色（透明）
  // - color !== undefined → 用 color + opacity 组合
  // - color === undefined && fallbackColor → 用 fallbackColor（实色）
  // - 都没有 → 不设置背景
  const bgColor = (() => {
    if (color === "") return "transparent"
    const hex = color !== undefined ? color : (fallbackColor && fallbackColor !== "" ? fallbackColor : undefined)
    if (!hex) return undefined
    if (opacity !== undefined && opacity >= 0 && opacity <= 100) {
      const rgb = hexToRgb(hex)
      return rgb ? `rgba(${rgb.join(", ")}, ${opacity / 100})` : hex
    }
    return hex
  })()

  const handlePick = (c: string) => {
    onColorChange?.(c)
    // 第一次选颜色时，若 opacity 未设置，给一个默认透明度
    if (onOpacityChange && opacity === undefined) {
      onOpacityChange(OPACITY_DEFAULT)
    }
  }

  const handleOpacityInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const v = parseInt(e.target.value)
    if (!isNaN(v)) onOpacityChange?.(Math.max(OPACITY_MIN, Math.min(OPACITY_MAX, v)))
  }

  // 当前用于滑块显示的 opacity 值
  const sliderValue = opacity ?? OPACITY_DEFAULT
  const customRgb = color ? hexToRgb(color) : undefined
  const ink = DARK_COLORS.some(swatch => swatch.value === color)
    ? "light"
    : customRgb && readableInk(customRgb)
  const widgetTextColor = customRgb && className?.split(" ").includes("garden-widget-surface")
    ? ink === "light"
      ? `oklch(from ${color} 0.89 c h)`
      : `oklch(from ${color} 0.37 calc(c * 1.3) h)`
    : undefined

  return (
    <div
      data-widget-ink={ink}
      className={cn(
        "w-full h-full relative group overflow-hidden rounded-xl",
        className
      )}
      style={{
        isolation: "isolate",
        position: "relative",
        backgroundColor: bgColor,
        color: widgetTextColor,
      }}
    >
      {children}

      {/* 左上角：颜色拾取按钮 */}
      {!disableColorPicker && (onColorChange || onOpacityChange) && (
        <div
          ref={paletteBtnRef}
          className={cn(
            "item-wrapper-palette p-1 rounded-md bg-zinc-800/80 border border-white/10 text-white shadow-md cursor-pointer",
            "opacity-0 group-hover:opacity-100 transition-opacity pointer-events-auto",
            paletteOpen && "opacity-100"
          )}
          style={{ zIndex: 9999, position: "absolute", top: "8px", insetInlineStart: "var(--item-palette-start, var(--spacing-2))", insetInlineEnd: "var(--item-palette-end, auto)" }}
          title="改变颜色"
          onClick={(e) => {
            e.stopPropagation()
            setPaletteOpen((v) => !v)
          }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <Palette className="w-3.5 h-3.5" />
        </div>
      )}

      {/* 颜色 + 透明度面板（Portal 到 body） */}
      {paletteOpen && panelPos && createPortal(
        <div
          ref={panelRef}
          className="ds-popover fixed flex flex-col gap-2"
          style={{
            top: `${panelPos.top}px`,
            left: `${panelPos.left}px`,
            width: `${PANEL_WIDTH}px`,
            padding: "var(--spacing-3)",
            zIndex: "var(--z-popover)",
          }}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          {/* 预设颜色网格 */}
          {PALETTE_ROWS.map((row) => (
            <div key={row[0].value} className="grid grid-cols-6 gap-1.5">
              {row.map((c) => {
                const isActive = color === c.value
                return (
                  <button
                    key={c.label}
                    type="button"
                    title={c.label}
                    aria-pressed={isActive}
                    onClick={() => handlePick(c.value)}
                    className={cn(
                      "w-6 h-6 rounded-md border",
                      isActive
                        ? "border-[var(--color-accent-500)] ring-1 ring-[var(--color-accent-500)]"
                        : "border-[var(--border-medium)] hover:border-[var(--color-accent-500)]"
                    )}
                    style={{ backgroundColor: c.value }}
                  />
                )
              })}
            </div>
          ))}

          {/* 透明度滑块（40-80%） */}
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between text-xs text-[var(--color-text-secondary)]">
              <span>透明度</span>
              <span className="font-mono">{sliderValue}%</span>
            </div>
            <input
              type="range"
              min={OPACITY_MIN}
              max={OPACITY_MAX}
              value={sliderValue}
              onChange={handleOpacityInput}
              className="w-full h-1 accent-[var(--color-accent-500)] cursor-pointer"
              style={{ pointerEvents: "auto" }}
            />
          </div>
        </div>,
        document.body
      )}
    </div>
  )
}
