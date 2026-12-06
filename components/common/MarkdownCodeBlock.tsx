'use client'

/**
 * components/common/MarkdownCodeBlock.tsx
 * Markdown 代码块外壳（语言标签 + 复制按钮 + 内容）。
 *
 * 体积优化（2026-12）：
 *   语法高亮器（react-syntax-highlighter + Prism 语言包）拆到
 *   MarkdownCodeHighlight.tsx，并通过 next/dynamic（ssr:false）按需加载：
 *   - 首屏输出纯 <pre><code>，内容不丢、SEO 正常；
 *   - 客户端挂载后才下载高亮器，题面首屏不再被 600KB+ 的高亮器拖住。
 */
import { useSyncExternalStore } from 'react'
import dynamic from 'next/dynamic'
import SampleDataBlock from './SampleDataBlock'
import CopyButton from './CopyButton'

const MarkdownCodeHighlight = dynamic(() => import('./MarkdownCodeHighlight'), {
  ssr: false,
  loading: () => null,
})

// 视为「纯文本/数据块」的语言标识（洛谷/Hydro 题面常见 ```plain）
// 这些代码块不需要语法高亮工具栏，应与题面样例输入/输出一致
const PLAIN_LANGS = new Set(['plain', 'plaintext', 'text', 'txt', 'output', 'sample', 'console'])

const LANGUAGE_LABELS: Record<string, string> = {
  cpp: 'C++',
  c: 'C',
  cxx: 'C++',
  cc: 'C++',
  python: 'Python',
  py: 'Python',
  python3: 'Python',
  java: 'Java',
  javascript: 'JavaScript',
  js: 'JavaScript',
  typescript: 'TypeScript',
  ts: 'TypeScript',
  go: 'Go',
  rust: 'Rust',
  text: 'Text',
  plaintext: 'Text',
}

function languageLabel(lang: string): string {
  const key = (lang || 'text').toLowerCase()
  if (key === 'c++' || key === 'cxx' || key === 'cc') return 'C++'
  if (key === 'py' || key === 'python3') return 'Python'
  if (key === 'js') return 'JavaScript'
  if (key === 'ts') return 'TypeScript'
  return LANGUAGE_LABELS[key] || 'Text'
}

/** 是否是纯文本/数据块（走 SampleDataBlock 而不是代码高亮） */
function isPlainLang(lang: string): boolean {
  const key = (lang || '').toLowerCase()
  return PLAIN_LANGS.has(key)
}

export default function MarkdownCodeBlock({ language, code }: { language: string; code: string }) {
  const label = languageLabel(language)
  // 用 useSyncExternalStore 判断「是否已在客户端」：SSR 快照为 false（输出纯文本），
  // 客户端快照为 true（升级为高亮版本）。比 useEffect + setState 更符合 React 的并发语义，
  // 也避免 react-hooks/set-state-in-effect 规则告警。
  const mounted = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false
  )

  // 题面里的纯文本/数据块（```plain 等）：走 SampleDataBlock 与样例输入输出一致
  if (isPlainLang(language)) {
    return <SampleDataBlock code={code} />
  }

  return (
    <div className="markdown-code-shell group">
      <div className="markdown-code-toolbar">
        <span className="markdown-code-lang">{label}</span>
        <CopyButton
          code={code}
          className="markdown-code-copy"
          iconClassName="w-3.5 h-3.5"
          showLabel
        />
      </div>
      <div className="markdown-code-body">
        {mounted ? (
          <MarkdownCodeHighlight language={language} code={code} />
        ) : (
          <pre className="markdown-code-fallback">
            <code>{code}</code>
          </pre>
        )}
      </div>
    </div>
  )
}
