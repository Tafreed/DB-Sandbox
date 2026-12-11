// Bundle Monaco locally (no CDN) so the app also works as a single file.
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api'
import 'monaco-editor/esm/vs/editor/edcore.main'
import 'monaco-editor/esm/vs/basic-languages/sql/sql.contribution'
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker&inline'
import { loader } from '@monaco-editor/react'
import { registerIntellisense } from './intellisense'
import { initialThemeId, themeInfo } from '../themes'

;(self as any).MonacoEnvironment = { getWorker: () => new EditorWorker() }
loader.config({ monaco })

const base = (dark: boolean): monaco.editor.IStandaloneThemeData => ({
  base: dark ? 'vs-dark' : 'vs',
  inherit: true,
  rules: dark
    ? [
        { token: 'keyword', foreground: 'C19BFF' }, { token: 'operator', foreground: 'C19BFF' },
        { token: 'string', foreground: '49C5AA' }, { token: 'number', foreground: 'E3B341' },
        { token: 'type', foreground: '9BC1F0' }, { token: 'predefined', foreground: '9BC1F0' },
        { token: 'comment', foreground: '8A7F99', fontStyle: 'italic' }, { token: 'identifier', foreground: 'F0F4F3' },
      ]
    : [
        { token: 'keyword', foreground: '6A3FD0' }, { token: 'operator', foreground: '6A3FD0' },
        { token: 'string', foreground: '12836B' }, { token: 'number', foreground: '9A6B00' },
        { token: 'type', foreground: '2B6CB5' }, { token: 'predefined', foreground: '2B6CB5' },
        { token: 'comment', foreground: '8A7F99', fontStyle: 'italic' },
      ],
  colors: dark
    ? { 'editor.background': '#120D1A', 'editor.lineHighlightBackground': '#1B1426', 'editorLineNumber.foreground': '#5C516B', 'editorCursor.foreground': '#C19BFF', 'editor.selectionBackground': '#A76AFF44', 'editorSuggestWidget.background': '#191224', 'editorSuggestWidget.border': '#3A2C52', 'editorSuggestWidget.selectedBackground': '#2E2145', 'editorHoverWidget.background': '#191224', 'editorHoverWidget.border': '#3A2C52', 'editorWidget.background': '#191224' }
    : { 'editor.background': '#FFFFFF', 'editor.lineHighlightBackground': '#F6F2FB', 'editorCursor.foreground': '#6A3FD0', 'editor.selectionBackground': '#6A3FD033' },
})

/** Apply a theme to <html> and (re)define its matching editor theme from the CSS variables. Returns the editor theme name. */
export function applyPalette(palette: string): string {
  const mode = themeInfo(palette).mode, dark = mode === 'dark'
  document.documentElement.dataset.palette = palette
  document.documentElement.dataset.theme = mode
  const cs = getComputedStyle(document.documentElement)
  const hex = (n: string, fb: string) => { const v = cs.getPropertyValue(n).trim(); return /^#[0-9a-f]{6}$/i.test(v) ? v.slice(1).toUpperCase() : fb }
  const c = { bg: hex('--panel', '120D1A'), bg2: hex('--panel2', '191224'), bg3: hex('--panel3', '221833'), ink: hex('--ink', 'F0F4F3'), faint: hex('--faint', '8E839E'), accent: hex('--lilac', 'C19BFF'), primary: hex('--violet', 'A76AFF'), mint: hex('--mint', '49C5AA'), gold: hex('--gold', 'E3B341'), sky: hex('--sky', '9BC1F0') }
  const name = `dbs-${palette}`
  monaco.editor.defineTheme(name, {
    base: dark ? 'vs-dark' : 'vs', inherit: true,
    rules: [
      { token: 'keyword', foreground: c.accent }, { token: 'operator', foreground: c.accent },
      { token: 'string', foreground: c.mint }, { token: 'number', foreground: c.gold },
      { token: 'type', foreground: c.sky }, { token: 'predefined', foreground: c.sky },
      { token: 'comment', foreground: c.faint, fontStyle: 'italic' }, { token: 'identifier', foreground: c.ink },
    ],
    colors: {
      'editor.background': `#${c.bg}`, 'editor.foreground': `#${c.ink}`, 'editor.lineHighlightBackground': `#${c.bg2}`, 'editorLineNumber.foreground': `#${c.faint}`,
      'editorCursor.foreground': `#${c.accent}`, 'editor.selectionBackground': `#${c.primary}${dark ? '44' : '33'}`,
      'editorSuggestWidget.background': `#${c.bg2}`, 'editorSuggestWidget.border': `#${c.bg3}`, 'editorSuggestWidget.selectedBackground': `#${c.bg3}`,
      'editorSuggestWidget.foreground': `#${c.ink}`, 'editorHoverWidget.background': `#${c.bg2}`, 'editorHoverWidget.border': `#${c.bg3}`, 'editorWidget.background': `#${c.bg2}`,
    },
  })
  return name
}

let done = false
export function setupMonaco() {
  if (done) return monaco
  done = true
  monaco.editor.defineTheme('dbs-dark', base(true))
  monaco.editor.defineTheme('dbs-light', base(false))

  monaco.languages.register({ id: 'mongo' })
  monaco.languages.setMonarchTokensProvider('mongo', {
    tokenizer: {
      root: [
        [/\bdb\b/, 'keyword'],
        [/\$\w+/, 'keyword'],
        [/\b(true|false|null)\b/, 'type'],
        [/"([^"\\]|\\.)*"/, 'string'], [/'([^'\\]|\\.)*'/, 'string'],
        [/-?\d+(\.\d+)?/, 'number'],
        [/\/\/.*$/, 'comment'],
        [/\.(\w+)(?=\()/, 'predefined'],
      ],
    },
  })
  monaco.languages.setLanguageConfiguration('mongo', { brackets: [['{', '}'], ['[', ']'], ['(', ')']], autoClosingPairs: [{ open: '{', close: '}' }, { open: '[', close: ']' }, { open: '(', close: ')' }, { open: '"', close: '"' }] })

  monaco.languages.register({ id: 'redis' })
  monaco.languages.setMonarchTokensProvider('redis', {
    ignoreCase: true,
    luaKw: ['local', 'if', 'then', 'else', 'elseif', 'end', 'for', 'in', 'do', 'while', 'repeat', 'until', 'return', 'function', 'and', 'or', 'not', 'nil', 'true', 'false', 'break'],
    tokenizer: {
      root: [
        [/^\s*#.*$/, 'comment'],
        [/^\s*\w+/, 'keyword'],
        [/\b(EX|PX|NX|XX|WITHSCORES|MATCH|COUNT)\b/, 'type'],
        [/"/, { token: 'string', next: '@lua' }],
        [/'[^']*'/, 'string'],
        [/\b-?\d+\b/, 'number'],
      ],
      lua: [
        [/"/, { token: 'string', next: '@pop' }],
        [/--.*$/, 'comment'],
        [/redis\.(p?call|status_reply|error_reply)/, 'predefined'],
        [/\b(KEYS|ARGV)\b/, 'type'],
        [/'[^']*'/, 'string'],
        [/\b\d+(\.\d+)?\b/, 'number'],
        [/[a-zA-Z_]\w*/, { cases: { '@luaKw': 'keyword', '@default': 'identifier' } }],
        [/\.\.|==|~=|<=|>=|[<>+\-*\/#=]/, 'operator'],
      ],
    },
  } as any)

  monaco.languages.register({ id: 'cypher' })
  monaco.languages.setMonarchTokensProvider('cypher', {
    ignoreCase: true,
    keywords: ['MATCH', 'OPTIONAL', 'WHERE', 'RETURN', 'CREATE', 'MERGE', 'SET', 'DELETE', 'DETACH', 'WITH', 'AS', 'DISTINCT', 'LIMIT', 'ORDER', 'BY', 'AND', 'OR', 'NOT', 'COUNT'],
    tokenizer: {
      root: [
        [/\/\/.*$/, 'comment'],
        [/:\s*[A-Za-z_]\w*/, 'type'],
        [/[A-Za-z_]\w*/, { cases: { '@keywords': 'keyword', '@default': 'identifier' } }],
        [/"[^"]*"/, 'string'], [/'[^']*'/, 'string'],
        [/-?\d+(\.\d+)?/, 'number'],
        [/-\[|\]->|\]-|<-\[|->|<-/, 'operator'],
      ],
    },
  })
  monaco.languages.setLanguageConfiguration('cypher', { brackets: [['(', ')'], ['[', ']'], ['{', '}']], autoClosingPairs: [{ open: '(', close: ')' }, { open: '[', close: ']' }, { open: '{', close: '}' }, { open: '"', close: '"' }] })

  registerIntellisense(monaco)
  applyPalette(initialThemeId())
  return monaco
}
export { monaco }
