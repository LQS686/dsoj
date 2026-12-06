'use client'

/**
 * components/common/MarkdownCodeHighlight.tsx
 * 语法高亮实现（重依赖：react-syntax-highlighter + Prism 语言包）。
 *
 * 为什么要单独拆文件：
 *   之前 MarkdownCodeBlock 直接静态引入 8 种 Prism 语言包，题面首屏就被迫加载
 *   整个高亮器。现在由 MarkdownCodeBlock 通过 `next/dynamic`（ssr:false）按需加载：
 *   - 首屏 SSR 输出纯 <pre><code>（内容不会丢，SEO 正常）；
 *   - 客户端挂载后才下载高亮器并替换为着色版本。
 *
 * 语言只保留 OJ 题面里真正会出现的三种（cpp / c / python）：
 *   - 平台已移除 Java / JS / TS 评测，题面代码块基本只有这三种；
 *   - 少注册 5 个语言包可显著缩小 chunk（每种约 10–25KB）。
 */
import { PrismLight as SyntaxHighlighter } from 'react-syntax-highlighter'
import { vs } from 'react-syntax-highlighter/dist/esm/styles/prism'
import cpp from 'react-syntax-highlighter/dist/esm/languages/prism/cpp'
import c from 'react-syntax-highlighter/dist/esm/languages/prism/c'
import python from 'react-syntax-highlighter/dist/esm/languages/prism/python'

SyntaxHighlighter.registerLanguage('cpp', cpp)
SyntaxHighlighter.registerLanguage('c', c)
SyntaxHighlighter.registerLanguage('python', python)

const LANGUAGE_ALIASES: Record<string, string> = {
  'c++': 'cpp',
  cxx: 'cpp',
  cc: 'cpp',
  py: 'python',
  python3: 'python',
}

/** VS 浅色主题：去掉自带灰底，交给外壳控制 */
const CODE_THEME = {
  ...vs,
  'code[class*="language-"]': {
    ...vs['code[class*="language-"]'],
    background: 'transparent',
    fontFamily: 'var(--font-mono)',
    fontSize: '0.8125rem',
    lineHeight: '1.7',
    color: '#1f2328',
  },
  'pre[class*="language-"]': {
    ...vs['pre[class*="language-"]'],
    background: 'transparent',
    fontFamily: 'var(--font-mono)',
    fontSize: '0.8125rem',
    lineHeight: '1.7',
    margin: 0,
    padding: 0,
    border: 'none',
    boxShadow: 'none',
  },
}

export function normalizeHighlighterLanguage(lang: string): string {
  const key = (lang || 'text').toLowerCase()
  return LANGUAGE_ALIASES[key] || key
}

export default function MarkdownCodeHighlight({
  language,
  code,
}: {
  language: string
  code: string
}) {
  const hlLang = normalizeHighlighterLanguage(language)
  return (
    <SyntaxHighlighter
      style={CODE_THEME}
      language={hlLang}
      PreTag="div"
      showLineNumbers={code.split('\n').length >= 8}
      lineNumberStyle={{
        minWidth: '2.25em',
        paddingRight: '1em',
        color: '#8b949e',
        userSelect: 'none',
      }}
      customStyle={{
        margin: 0,
        padding: 0,
        background: 'transparent',
        fontSize: '0.8125rem',
        lineHeight: 1.7,
      }}
      codeTagProps={{
        style: {
          fontFamily: 'var(--font-mono)',
          fontSize: '0.8125rem',
          lineHeight: 1.7,
        },
      }}
    >
      {code}
    </SyntaxHighlighter>
  )
}
