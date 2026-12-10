import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store'
import { ENGINES, engines, info } from '../data/engines'
import { api } from '../data/api'
import { DataView } from '../views/DataView'
import { ExecPanel } from '../exec/ExecPanel'
import { PlainWords } from '../exec/PlainWords'
import { QueryEditor } from '../editor/QueryEditor'
import { Icon, Legend, Panel } from '../ui'
import type { EngineId } from '../types'

export function EnginePicker() {
  const { engine, setEngine, running } = useStore()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const f = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', f)
    return () => document.removeEventListener('mousedown', f)
  }, [])
  const cur = info(engine)
  return (
    <div className="picker" ref={ref}>
      <button className="pick-btn" onClick={() => setOpen(o => !o)} disabled={running} aria-expanded={open}>
        <span className="dot" style={{ background: cur.color }} />
        <b>{cur.type}</b><span className="muted">· {cur.engine}</span>
        <Icon n="expand_more" />
      </button>
      {open && (
        <div className="pick-pop" role="listbox">
          {ENGINES.map(e => (
            <button key={e.id} className={'pick-item' + (e.id === engine ? ' on' : '')} onClick={() => { setEngine(e.id); setOpen(false) }} role="option" aria-selected={e.id === engine}>
              <span className="d" style={{ background: e.color }} />
              <span><b>{e.type}</b> <span className="muted">· {e.engine}</span>{!e.mvp && <span className="tpill" style={{ marginLeft: 6 }}>{e.phase}</span>}<small>{e.blurb}</small></span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export function SandboxTop() {
  const { engine, dataset, reset, running } = useStore()
  const ds = dataset[engine]
  if (!engines[engine]) return <EnginePicker />
  return (
    <div className="row">
      <EnginePicker />
      <select value={ds} disabled={running} onChange={e => reset(engine, e.target.value as any)} aria-label="Dataset">
        <option value="seeded">Dataset: shop (seeded)</option>
        <option value="empty">Start from scratch</option>
      </select>
      <button className="ghost" disabled={running} onClick={() => reset(engine, ds)} title="Restore the dataset"><Icon n="restart_alt" />Reset</button>
    </div>
  )
}

export function Sandbox() {
  const { engine, views, queries, setQuery, run, running, history, dataset } = useStore()
  const eng = engines[engine]
  const meta = info(engine)
  if (!eng) return <ComingSoon id={engine} />
  const q = queries[engine] ?? eng.presets[0].query
  const doRun = (text: string, explain = false) => run(text, { explainOnly: explain })
  return (
    <div className="sandbox">
      <div className="stack">
        <Panel kicker={meta.type} title={`${meta.engine} · ${dataset[engine] === 'empty' ? 'empty sandbox' : 'shop'}`} right={<Legend />}>
          <DataView data={views[engine]} />
        </Panel>
        <Panel kicker="query" title={{ sql: 'SQL', mongo: 'MongoDB shell', redis: 'Redis commands', cypher: 'Cypher' }[eng.lang]} pad={false}
          right={<span className="faint" style={{ fontSize: 12 }}>Autocomplete with <kbd>Ctrl</kbd> <kbd>Space</kbd> · hover for docs</span>}>
          <div className="pb" style={{ paddingBottom: 10 }}>
            <div className="row">
              {eng.presets.map(p => (
                <button key={p.name} className="chip" disabled={running} title={p.blurb} onClick={() => { setQuery(engine, p.query); doRun(p.query) }}>
                  <Icon n="play_arrow" style={{ fontSize: 16, color: 'var(--lilac)' }} />{p.name}
                </button>
              ))}
            </div>
          </div>
          <div className="editor-wrap">
            <QueryEditor key={engine} path={`sandbox-${engine}`} lang={eng.lang} value={q} onChange={v => setQuery(engine, v)} onRun={(t, ex) => !running && doRun(t, ex)} validate={t => api.validate(engine, t)} height={200} />
          </div>
          <div className="edbar">
            <button className="primary" disabled={running} onClick={() => doRun(q)}><Icon n="play_arrow" />Run</button>
            {eng.lang === 'sql' && <button disabled={running} onClick={() => doRun(q, true)}><Icon n="account_tree" />Explain only</button>}
            <span className="grow" />
            <span className="faint" style={{ fontSize: 12 }}><kbd>⌘/Ctrl</kbd> <kbd>Enter</kbd> run · select text to run part</span>
          </div>
        </Panel>
        {history.length > 0 && (
          <Panel kicker="history" title="Recent queries">
            <div className="stack" style={{ gap: 6 }}>
              {history.slice(0, 6).map(h => (
                <button key={h.at} className="ghost" style={{ justifyContent: 'flex-start', width: '100%', textAlign: 'left' }} onClick={() => { useStore.getState().setEngine(h.engine as EngineId); setQuery(h.engine, h.query) }}>
                  <Icon n={h.ok ? 'check_circle' : 'error'} style={{ color: h.ok ? 'var(--mint)' : 'var(--coral)' }} />
                  <span className="mono" style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12 }}>{h.query.replace(/\s+/g, ' ')}</span>
                  <span className="faint mono" style={{ fontSize: 11 }}>{info(h.engine).engine} · {h.ms.toFixed(2)} ms</span>
                </button>
              ))}
            </div>
          </Panel>
        )}
      </div>
      <div className="stack">
        <PlainWords />
        <ExecPanel />
      </div>
    </div>
  )
}

function ComingSoon({ id }: { id: EngineId }) {
  const e = info(id)
  return (
    <Panel>
      <div className="coming">
        <span className="dot" style={{ width: 14, height: 14, background: e.color }} />
        <span className="kicker">{e.phase} · {e.type}</span>
        <h2>{e.engine}</h2>
        <p>{e.preview}</p>
        <p className="faint" style={{ fontSize: 13 }}>It plugs into the same editor, data view and execution panel as the four engines you can use today.</p>
        <button onClick={() => useStore.getState().setEngine('pg')}><Icon n="arrow_back" />Back to PostgreSQL</button>
      </div>
    </Panel>
  )
}
