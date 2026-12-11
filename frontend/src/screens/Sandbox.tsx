import { useCallback, useEffect, useRef, useState } from 'react'
import { useStore } from '../store'
import { ENGINES, info } from '../data/engines'
import { DOCKER_SERVICE, IS_LIVE, LANG, api, type Health } from '../data/api'
import { API_URL } from '../data/live'
import { DataView } from '../views/DataView'
import { ExecPanel } from '../exec/ExecPanel'
import { PlainWords } from '../exec/PlainWords'
import { QueryEditor } from '../editor/QueryEditor'
import { Icon, Legend, LiveBadge, Panel, ResultTable } from '../ui'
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
  const { engine, dataset, reset, running, health } = useStore()
  const ds = dataset[engine]
  if (!LANG[engine] || health[engine] !== 'ok') return <EnginePicker />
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
  const { engine, views, queries, setQuery, run, running, history, dataset, presets: allPresets, health, steps, result, speed, setSpeed } = useStore()
  const [inspectTab, setInspectTab] = useState<'plain' | 'plan' | 'result'>('plain')
  const [drawer, setDrawer] = useState<'examples' | 'history' | null>(null)
  const lang = LANG[engine]
  const meta = info(engine)
  const validate = useCallback((t: string, signal?: AbortSignal) => api.validate(engine, t, signal), [engine])

  if (!lang) return <ComingSoon id={engine} />
  const h = health[engine] ?? 'loading'
  if (h !== 'ok') return <EngineDown id={engine} health={h} />

  const presets = allPresets[engine] ?? []
  const q = queries[engine] ?? presets[0]?.query ?? ''
  const doRun = (text: string, explain = false) => run(text, { explainOnly: explain })

  const outTab = inspectTab
  return (
    <div className="sbx">
      {/* Full-width stage: the data you are querying, with live highlights */}
      <section className={'panel stage' + (running ? ' glow' : '')}>
        <div className="ph">
          <span className="kicker">{meta.type}</span>
          <h3>{meta.engine} · {dataset[engine] === 'empty' ? 'empty sandbox' : 'shop data'}</h3>
          <span className="grow" />
          {IS_LIVE && <LiveBadge label={`${meta.engine} live`} />}
          <Legend />
        </div>
        <div className="pb stage-body">
          <DataView data={views[engine]} />
        </div>
      </section>

      {/* Console: write on the left, read what happened on the right */}
      <div className="console">
        <Panel
          kicker="query"
          title={{ sql: 'SQL editor', mongo: 'MongoDB shell', redis: 'Redis commands', cypher: 'Cypher editor' }[lang]}
          pad={false}
          right={
            <div className="row" style={{ gap: 6 }}>
              <button type="button" className={'chip' + (drawer === 'examples' ? ' on' : '')} onClick={() => setDrawer(d => (d === 'examples' ? null : 'examples'))}>
                <Icon n="auto_awesome_motion" style={{ fontSize: 15, color: 'var(--lilac)' }} />Examples ({presets.length})
              </button>
              {history.length > 0 && (
                <button type="button" className={'chip' + (drawer === 'history' ? ' on' : '')} onClick={() => setDrawer(d => (d === 'history' ? null : 'history'))}>
                  <Icon n="history" style={{ fontSize: 15 }} />Recent
                </button>
              )}
            </div>
          }
        >
          {drawer === 'examples' && presets.length > 0 && (
            <div className="drawer">
              {presets.map(p => (
                <button key={p.name} className="drawer-item" disabled={running} onClick={() => { setQuery(engine, p.query); setDrawer(null); doRun(p.query) }}>
                  <Icon n="play_arrow" style={{ fontSize: 16, color: 'var(--lilac)' }} />
                  <span><b>{p.name}</b><small>{p.blurb}</small></span>
                </button>
              ))}
            </div>
          )}
          {drawer === 'history' && history.length > 0 && (
            <div className="drawer">
              {history.slice(0, 6).map(item => (
                <button key={item.at} className="drawer-item" onClick={() => { useStore.getState().setEngine(item.engine as EngineId); setQuery(item.engine, item.query); setDrawer(null) }}>
                  <Icon n={item.ok ? 'check_circle' : 'error'} style={{ color: item.ok ? 'var(--mint)' : 'var(--coral)' }} />
                  <span style={{ minWidth: 0 }}><b className="mono" style={{ fontWeight: 400, fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', display: 'block' }}>{item.query.replace(/\s+/g, ' ')}</b><small>{info(item.engine).engine} · {item.ms.toFixed(2)} ms</small></span>
                </button>
              ))}
            </div>
          )}
          <div className="editor-wrap">
            <QueryEditor key={engine} path={`sandbox-${engine}`} lang={lang} value={q} onChange={v => setQuery(engine, v)} onRun={(t, ex) => !running && doRun(t, ex)} validate={validate} height={200} />
          </div>
          <div className="edbar">
            <button className="primary" disabled={running} onClick={() => doRun(q)}><Icon n="play_arrow" />Run query</button>
            {lang === 'sql' && <button disabled={running} onClick={() => doRun(q, true)}><Icon n="account_tree" />Explain only</button>}
            <span className="grow" />
            <span className="faint" style={{ fontSize: 12 }}><kbd>⌘/Ctrl</kbd> <kbd>Enter</kbd> run · <kbd>Ctrl</kbd> <kbd>Space</kbd> suggest</span>
          </div>
        </Panel>

        <Panel
          kicker="how it ran"
          glow={running}
          title={outTab === 'plain' ? 'In plain words' : outTab === 'plan' ? 'Plan and timings' : 'Result'}
          right={
            <div className="row" style={{ gap: 8 }}>
              <div className="seg">
                <button type="button" className={outTab === 'plain' ? 'on' : ''} onClick={() => setInspectTab('plain')}>Plain words</button>
                <button type="button" className={outTab === 'plan' ? 'on' : ''} onClick={() => setInspectTab('plan')}>Plan{steps.length ? ` (${steps.length})` : ''}</button>
                <button type="button" className={outTab === 'result' ? 'on' : ''} onClick={() => setInspectTab('result')}>Result{result ? ` (${result.rows.length})` : ''}</button>
              </div>
              {outTab === 'plan' && (
                <div className="seg" title="Replay speed">
                  {[0.5, 1, 2, 4].map(x => <button key={x} type="button" className={speed === x ? 'on' : ''} onClick={() => setSpeed(x)}>{x}×</button>)}
                </div>
              )}
            </div>
          }
        >
          <div className="console-out">
            {outTab === 'plain' && <PlainWords bare />}
            {outTab === 'plan' && <ExecPanel bare hideResult />}
            {outTab === 'result' && (result
              ? (result.rows.length ? <ResultTable columns={result.columns} rows={result.rows} /> : <div className="empty">0 rows returned</div>)
              : <div className="empty">Run a query to see the rows it returns.</div>)}
          </div>
        </Panel>
      </div>
    </div>
  )
}

function EngineDown({ id, health }: { id: EngineId; health: Health }) {
  const e = info(id)
  const { connect, healthMsg } = useStore()
  const [busy, setBusy] = useState(false)
  const retry = async () => { setBusy(true); try { await connect() } finally { setBusy(false) } }
  if (health === 'loading') return <Panel><div className="coming"><span className="kicker">{e.type}</span><h2>{e.engine}</h2><p className="faint">Connecting to the backend…</p></div></Panel>
  const cmd = health === 'offline'
    ? `cd backend && uv run uvicorn app.main:app --port ${new URL(API_URL).port || 8000}`
    : `docker compose --profile core up -d --wait ${DOCKER_SERVICE[id]}`
  const why = {
    offline: <>The API at <span className="mono">{API_URL}</span> isn't answering. Start it from the project folder:</>,
    down: <>The backend is running, but {e.engine} doesn't answer{healthMsg[id] ? <> (<span className="mono">{healthMsg[id]}</span>)</> : null}. Start its container (Docker Desktop must be running):</>,
    missing: <>The backend has no {e.engine} adapter yet (<span className="mono">backend/app/adapters/</span>). Once it lands, restart the API and make sure the container is up:</>,
  }[health as 'offline' | 'down' | 'missing']
  return (
    <Panel>
      <div className="coming">
        <span className="dot" style={{ width: 14, height: 14, background: 'var(--coral)' }} />
        <span className="kicker">live backend · {e.type}</span>
        <h2>{e.engine} isn't available</h2>
        <p>{why}</p>
        <pre className="plan code" style={{ textAlign: 'left', userSelect: 'all' }}>{health === 'missing' ? `docker compose --profile core up -d --wait ${DOCKER_SERVICE[id]}` : cmd}</pre>
        <button onClick={retry} disabled={busy}><Icon n="refresh" />{busy ? 'Checking…' : 'Check again'}</button>
      </div>
    </Panel>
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
