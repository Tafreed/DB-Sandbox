import Editor, { type OnMount } from '@monaco-editor/react'
import { useEffect, useRef } from 'react'
import { monaco, setupMonaco } from './monaco'
import type { Diagnostic, Lang } from '../types'
import { useStore } from '../store'

setupMonaco()

interface Props {
  lang: Lang
  value: string
  onChange(v: string): void
  onRun?(q: string, explain: boolean): void
  validate?(q: string): Diagnostic[]
  height?: number | string
  readOnly?: boolean
  path?: string
}

export function QueryEditor({ lang, value, onChange, onRun, validate, height = 180, readOnly, path }: Props) {
  const theme = useStore(s => s.theme)
  const ed = useRef<Parameters<OnMount>[0] | null>(null)
  const runRef = useRef(onRun)
  const valRef = useRef(validate)
  runRef.current = onRun
  valRef.current = validate

  const lint = () => {
    const model = ed.current?.getModel()
    if (!model || !valRef.current) return
    const d = valRef.current(model.getValue())
    monaco.editor.setModelMarkers(model, 'dbs', d.map(x => ({
      message: x.message, startLineNumber: x.line, endLineNumber: x.line, startColumn: x.col, endColumn: Math.max(x.endCol, x.col + 1),
      severity: x.severity === 'error' ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning,
    })))
  }

  useEffect(() => {
    const t = setTimeout(lint, 350)
    return () => clearTimeout(t)
  }, [value, validate])

  const onMount: OnMount = editor => {
    ed.current = editor
    const run = (explain: boolean) => {
      const sel = editor.getSelection()
      const model = editor.getModel()!
      const text = sel && !sel.isEmpty() ? model.getValueInRange(sel) : model.getValue()
      runRef.current?.(text, explain)
    }
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => run(false))
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.Enter, () => run(true))
    lint()
  }

  return (
    <Editor
      height={height}
      language={lang}
      path={path}
      value={value}
      theme={theme === 'dark' ? 'dbs-dark' : 'dbs-light'}
      onChange={v => onChange(v ?? '')}
      onMount={onMount}
      options={{
        readOnly,
        minimap: { enabled: false },
        fontFamily: "'IBM Plex Mono', ui-monospace, monospace",
        fontSize: 13.5,
        lineHeight: 21,
        scrollBeyondLastLine: false,
        renderLineHighlight: 'line',
        padding: { top: 10, bottom: 10 },
        quickSuggestions: { other: true, strings: true, comments: false },
        suggestOnTriggerCharacters: true,
        wordBasedSuggestions: 'off',
        tabSize: 2,
        automaticLayout: true,
        fixedOverflowWidgets: true,
        overviewRulerLanes: 0,
        hideCursorInOverviewRuler: true,
        scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
        suggest: { showStatusBar: true, preview: true },
      }}
    />
  )
}
