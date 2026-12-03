/**
 * 音乐工作台 bundle 的组件库收口。
 *
 * 主应用 `@/component-library` barrel 还 re-export Markdown / CodeEditor
 * （mermaid / monaco 等重依赖）；插件 bundle 只需要 design-system 的 web
 * 组件，构建时用 alias 指向本文件，避免把重依赖打进插件包。
 */
export * from '@ai00-x/design-system/web';

// meditor 的内联预览模块经由公共依赖链被静态引用；音乐工作台不渲染它，
// 但构建需要该导出（否则 Rollup 报 missing export）。
export {
  Markdown as MarkdownRenderer,
  type MarkdownProps as MarkdownRendererProps,
} from './component-library/components/Markdown/Markdown';
