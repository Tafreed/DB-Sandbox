import { useCallback, useEffect, useRef, useState } from 'react'
import { useStore } from '../store'
import { ENGINES, info } from '../data/engines'
import { DOCKER_SERVICE, IS_LIVE, LANG, api, type Health } from '../data/api'
import { API_URL, live } from '../data/live'
import { DataView } from '../views/DataView'
import { ExecPanel } from '../exec/ExecPanel'
import { PlainWords } from '../exec/PlainWords'
import { plainStep, plainSummary } from '../exec/narrate'
import { QueryEditor } from '../editor/QueryEditor'
import { Icon, Legend, LiveBadge, Panel, ResultTable, Sim, cssVars, cx } from '../ui'
import css from './Sandbox.module.scss'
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
    <div className={css.picker} ref={ref}>
      <button className={css.pickBtn} onClick={() => setOpen(o => !o)} disabled={running} aria-expanded={open}>
        <span className="dot" style={cssVars({ '--c': cur.color })} />
        <b>{cur.type}</b><span className="muted">· {cur.engine}</span>
        <Icon n="expand_more" />
      </button>
      {open && (
        <div className={css.pickPop} role="listbox">
          {ENGINES.map(e => (
            <button key={e.id} className={cx(css.pickItem, e.id === engine && 'on')} onClick={() => { setEngine(e.id); setOpen(false) }} role="option" aria-selected={e.id === engine}>
              <span className={css.pickDot} style={cssVars({ '--c': e.color })} />
              <span><b>{e.type}</b> <span className="muted">· {e.engine}</span>{!e.mvp && <span className={cx('tpill', css.phase)}>{e.phase}</span>}<small>{e.blurb}</small></span>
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
  const { engine, views, queries, setQuery, run, running, history, dataset, presets: allPresets, health, steps, result, error, metrics, lastEvents, lastQuery, runId, speed, setSpeed } = useStore()
  const [inspectTab, setInspectTab] = useState<'plain' | 'plan' | 'result'>('plain')
  const [drawer, setDrawer] = useState<'examples' | 'history' | null>(null)
  const [tutor, setTutor] = useState<{ lines: string[]; source: string } | null>(null)
  const [tutorBusy, setTutorBusy] = useState(false)
  useEffect(() => { setTutor(null) }, [engine, runId])
  const lang = LANG[engine]
  const meta = info(engine)
  const validate = useCallback((t: string, signal?: AbortSignal) => api.validate(engine, t, signal), [engine])

  if (!lang) return <ComingSoon id={engine} />
  const h = health[engine] ?? 'loading'
  if (h !== 'ok') return <EngineDown id={engine} health={h} />

  const presets = allPresets[engine] ?? []
  const q = queries[engine] ?? presets[0]?.query ?? ''
  const doRun = (text: string, explain = false) => run(text, { explainOnly: explain })

  const buildRuleExplain = () => {
    const summary = plainSummary({
      engine: meta.engine,
      query: lastQuery || q,
      total: metrics?.total ?? steps.reduce((a, s) => a + s.ms, 0),
      examined: metrics?.examined ?? 0,
      out: metrics?.out ?? (result?.rows.length ?? 0),
      locks: metrics?.locks ?? 'none',
      error,
      labels: steps.map(s => s.label),
    }).text
    if (error) return [summary, `Exact engine message: ${error}`]
    const keyStep = [...steps]
      .filter(s => s.label !== 'Parse and plan' && !s.label.startsWith('Return ') && s.label !== 'Round trip to the server')
      .sort((a, b) => b.ms - a.ms)[0] ?? steps[0]
    const lines = [summary]
    if (keyStep) lines.push(`Key step (${keyStep.label}): ${plainStep(keyStep.label, keyStep.detail).text}`)
    if (metrics?.note) lines.push(metrics.note)
    return lines
  }

  const askTutor = async () => {
    if (tutorBusy || running || !lastEvents.length) return
    setTutorBusy(true)
    try {
      const ruleBased = buildRuleExplain()
      if (!IS_LIVE) { setTutor({ lines: ruleBased, source: 'rule-based in the mockup' }); return }
      try {
        const r = await live.tutor.explain({ engine, query: lastQuery || q, events: lastEvents })
        setTutor({ lines: r.text.split(/\n\s*\n/).filter(Boolean), source: `Claude · ${r.model}` })
      } catch (err: any) {
        setTutor({
          lines: [...ruleBased, `(The AI tutor isn't available: ${String(err?.message ?? err).replace(/\.+$/, '')}. This is the built-in rule-based explanation.)`],
          source: 'rule-based · live plan',
        })
      }
    } finally {
      setTutorBusy(false)
    }
  }

  const outTab = inspectTab
  return (
    <div className={css.sbx}>
      {/* Full-width stage: the data you are querying, with live highlights */}
      <section className={cx('panel', running && 'glow')}>
        <div className="ph">
          <span className="kicker">{meta.type}</span>
          <h3>{meta.engine} · {dataset[engine] === 'empty' ? 'empty sandbox' : 'shop data'}</h3>
          <span className="grow" />
          {IS_LIVE && <LiveBadge label={`${meta.engine} live`} />}
          <Legend />
        </div>
        <div className={css.stageBody}>
          <DataView data={views[engine]} />
        </div>
      </section>

      {/* Console: write on the left, read what happened on the right */}
      <div className={css.console}>
        <Panel
          kicker="query"
          title={{ sql: 'SQL editor', mongo: 'MongoDB shell', redis: 'Redis commands', cypher: 'Cypher editor' }[lang]}
          pad={false}
          right={
            <div className={cx('row', css.tight)}>
              <button type="button" className={cx('chip', drawer === 'examples' && 'on')} onClick={() => setDrawer(d => (d === 'examples' ? null : 'examples'))}>
                <Icon n="auto_awesome_motion" size={15} tone="lilac" />Examples ({presets.length})
              </button>
              {history.length > 0 && (
                <button type="button" className={cx('chip', drawer === 'history' && 'on')} onClick={() => setDrawer(d => (d === 'history' ? null : 'history'))}>
                  <Icon n="history" size={15} />Recent
                </button>
              )}
            </div>
          }
        >
          {drawer === 'examples' && presets.length > 0 && (
            <div className={css.drawer}>
              {presets.map(p => (
                <button key={p.name} className={css.drawerItem} disabled={running} onClick={() => { setQuery(engine, p.query); setDrawer(null); doRun(p.query) }}>
                  <Icon n="play_arrow" size={16} tone="lilac" />
                  <span><b>{p.name}</b><small>{p.blurb}</small></span>
                </button>
              ))}
            </div>
          )}
          {drawer === 'history' && history.length > 0 && (
            <div className={css.drawer}>
              {history.slice(0, 6).map(item => (
                <button key={item.at} className={css.drawerItem} onClick={() => { useStore.getState().setEngine(item.engine as EngineId); setQuery(item.engine, item.query); setDrawer(null) }}>
                  <Icon n={item.ok ? 'check_circle' : 'error'} tone={item.ok ? 'mint' : 'coral'} />
                  <span className={css.histText}><b className={cx('mono', css.histQuery)}>{item.query.replace(/\s+/g, ' ')}</b><small>{info(item.engine).engine} · {item.ms.toFixed(2)} ms</small></span>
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
            <span className={cx('faint', css.hint)}><kbd>⌘/Ctrl</kbd> <kbd>Enter</kbd> run · <kbd>Ctrl</kbd> <kbd>Space</kbd> suggest</span>
          </div>
        </Panel>

        <Panel
          kicker="how it ran"
          glow={running}
          title={outTab === 'plain' ? 'In plain words' : outTab === 'plan' ? 'Plan and timings' : 'Result'}
          right={
            <div className={cx('row', css.controls)}>
              {lastEvents.length > 0 && (
                <button type="button" className="chip" disabled={running || tutorBusy} onClick={askTutor}>
                  <Icon n="auto_awesome" size={15} tone="lilac" />{tutorBusy ? 'Thinking…' : 'Explain this run'}
                </button>
              )}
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
          {tutor && (
            <div className={css.tutor}>
              <div className={cx('row', css.tutorHead)}>
                <Icon n="auto_awesome" tone="lilac" />
                <b>Tutor</b>
                <span className="grow" />
                <Sim>{tutor.source}</Sim>
                <button type="button" className={cx('ghost', css.tutorClose)} onClick={() => setTutor(null)} aria-label="Dismiss tutor"><Icon n="close" size={15} /></button>
              </div>
              {tutor.lines.map((t, i) => <p key={i}>{t}</p>)}
            </div>
          )}
          <div className={css.consoleOut}>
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
        <span className={cx('dot', css.statusDot)} />
        <span className="kicker">live backend · {e.type}</span>
        <h2>{e.engine} isn't available</h2>
        <p>{why}</p>
        <pre className={cx('plan code', css.cmd)}>{health === 'missing' ? `docker compose --profile core up -d --wait ${DOCKER_SERVICE[id]}` : cmd}</pre>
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
        <span className={cx('dot', css.statusDot)} style={cssVars({ '--c': e.color })} />
        <span className="kicker">{e.phase} · {e.type}</span>
        <h2>{e.engine}</h2>
        <p>{e.preview}</p>
        <p className={cx('faint', css.small)}>It plugs into the same editor, data view and execution panel as the four engines you can use today.</p>
        <button onClick={() => useStore.getState().setEngine('pg')}><Icon n="arrow_back" />Back to PostgreSQL</button>
      </div>
    </Panel>
  )
}
