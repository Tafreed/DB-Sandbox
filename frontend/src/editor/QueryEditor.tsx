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
  /** Squiggles. May be async (live mode asks the API); stale answers are dropped. */
  validate?(q: string, signal?: AbortSignal): Diagnostic[] | Promise<Diagnostic[]>
  height?: number | string
  readOnly?: boolean
  path?: string
}

export function QueryEditor({ lang, value, onChange, onRun, validate, height = 180, readOnly, path }: Props) {
  const theme = useStore(s => s.theme)
  const palette = useStore(s => s.palette)
  const ed = useRef<Parameters<OnMount>[0] | null>(null)
  const runRef = useRef(onRun)
  const valRef = useRef(validate)
  runRef.current = onRun
  valRef.current = validate

  const lintSeq = useRef(0)
  const lintAbort = useRef<AbortController | null>(null)
  const lint = () => {
    const model = ed.current?.getModel()
    if (!model || !valRef.current) return
    const seq = ++lintSeq.current
    lintAbort.current?.abort()
    const ctrl = (lintAbort.current = new AbortController())
    const version = model.getVersionId()
    const apply = (d: Diagnostic[]) => {
      if (seq !== lintSeq.current || model.isDisposed() || model.getVersionId() !== version) return
      monaco.editor.setModelMarkers(model, 'dbs', d.map(x => ({
        message: x.message, startLineNumber: x.line, endLineNumber: x.line, startColumn: x.col, endColumn: Math.max(x.endCol, x.col + 1),
        severity: x.severity === 'error' ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning,
      })))
    }
    const d = valRef.current(model.getValue(), ctrl.signal)
    if (Array.isArray(d)) apply(d)
    else d.then(apply, () => {})
  }

  useEffect(() => {
    const t = setTimeout(lint, 350)
    return () => clearTimeout(t)
  }, [value, validate])
  useEffect(() => () => lintAbort.current?.abort(), [])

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
      theme={theme === 'dark' ? `dbs-dark-${palette}` : 'dbs-light'}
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
