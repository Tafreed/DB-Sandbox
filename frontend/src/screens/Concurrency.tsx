import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { IS_LIVE } from '../data/api'
import { API_URL, OfflineError, live, type LiveLabState } from '../data/live'
import { TxLab, type Level, type StepOut } from '../data/mock/txlab'
import { Tables } from '../views/DataView'
import { QueryEditor } from '../editor/QueryEditor'
import { hlKey } from '../store'
import { Icon, LiveBadge, Panel, Sim, Tabs } from '../ui'
import { PlainList } from '../exec/PlainWords'
import { plainTx } from '../exec/narrate'
import type { TableData } from '../types'

interface Script { name: string; level: Level; table: string; steps: ['T1' | 'T2', string][]; lesson: string }

export const SCRIPTS: Script[] = [
  {
    name: 'Last keyboard, two checkouts', level: 'READ COMMITTED', table: 'products',
    lesson: 'SELECT … FOR UPDATE takes a row lock, so T2 waits. When T1 commits, T2 re-reads the row, sees stock = 0 and gives up. No oversell.',
    steps: [['T1', 'BEGIN'], ['T2', 'BEGIN'], ['T1', 'SELECT stock FROM products WHERE id = 10 FOR UPDATE'], ['T2', 'SELECT stock FROM products WHERE id = 10 FOR UPDATE'], ['T1', 'UPDATE products SET stock = stock - 1 WHERE id = 10'], ['T1', 'COMMIT'], ['T2', 'ROLLBACK']],
  },
  {
    name: 'Lost update', level: 'READ COMMITTED', table: 'products',
    lesson: 'Both read stock = 5 and both write 4, so one sale disappears. READ COMMITTED lets the second write go ahead after the lock is released.',
    steps: [['T1', 'BEGIN'], ['T2', 'BEGIN'], ['T1', 'SELECT stock FROM products WHERE id = 11'], ['T2', 'SELECT stock FROM products WHERE id = 11'], ['T1', 'UPDATE products SET stock = 4 WHERE id = 11'], ['T2', 'UPDATE products SET stock = 4 WHERE id = 11'], ['T1', 'COMMIT'], ['T2', 'COMMIT']],
  },
  {
    name: 'Same race at repeatable read', level: 'REPEATABLE READ', table: 'products',
    lesson: 'At REPEATABLE READ, T2 is not allowed to overwrite a row changed after its snapshot. It fails with "could not serialize access" and the app retries.',
    steps: [['T1', 'BEGIN'], ['T2', 'BEGIN'], ['T1', 'SELECT stock FROM products WHERE id = 11'], ['T2', 'SELECT stock FROM products WHERE id = 11'], ['T1', 'UPDATE products SET stock = 4 WHERE id = 11'], ['T2', 'UPDATE products SET stock = 4 WHERE id = 11'], ['T1', 'COMMIT'], ['T2', 'ROLLBACK']],
  },
  {
    name: 'Deadlock', level: 'READ COMMITTED', table: 'accounts',
    lesson: 'T1 holds account 1 and wants 2; T2 holds 2 and wants 1. PostgreSQL finds the cycle and rolls one back. Fix: always lock rows in the same order.',
    steps: [['T1', 'BEGIN'], ['T2', 'BEGIN'], ['T1', 'UPDATE accounts SET balance = balance - 10 WHERE id = 1'], ['T2', 'UPDATE accounts SET balance = balance - 10 WHERE id = 2'], ['T1', 'UPDATE accounts SET balance = balance + 10 WHERE id = 2'], ['T2', 'UPDATE accounts SET balance = balance + 10 WHERE id = 1'], ['T1', 'COMMIT'], ['T2', 'ROLLBACK']],
  },
  {
    name: 'Write skew', level: 'SERIALIZABLE', table: 'doctors',
    lesson: 'Each doctor checks that someone else is on call, then leaves. They update different rows, so no lock conflicts. Only SERIALIZABLE notices the read/write cycle and aborts one.',
    steps: [['T1', 'BEGIN'], ['T2', 'BEGIN'], ['T1', 'SELECT count(*) FROM doctors WHERE on_call = true'], ['T2', 'SELECT count(*) FROM doctors WHERE on_call = true'], ['T1', 'UPDATE doctors SET on_call = false WHERE id = 1'], ['T2', 'UPDATE doctors SET on_call = false WHERE id = 2'], ['T1', 'COMMIT'], ['T2', 'COMMIT']],
  },
  {
    name: 'Dirty read attempt', level: 'READ COMMITTED', table: 'accounts',
    lesson: 'T2 reads while T1 has an uncommitted change. PostgreSQL never shows uncommitted data, at any isolation level, so T2 sees 100.',
    steps: [['T1', 'BEGIN'], ['T1', 'UPDATE accounts SET balance = 0 WHERE id = 1'], ['T2', 'BEGIN'], ['T2', 'SELECT balance FROM accounts WHERE id = 1'], ['T1', 'ROLLBACK'], ['T2', 'COMMIT']],
  },
]

const LEVELS: Level[] = ['READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE']
const TABLE_NAMES = ['accounts', 'products', 'doctors', 'customers']

export function Concurrency() {
  const [si, setSi] = useState(0)
  const script = SCRIPTS[si]
  const lab = useRef<TxLab>(null as any)
  const [, bump] = useReducer(x => x + 1, 0)
  const [pc, setPc] = useState(0)
  const [free, setFree] = useState({ T1: '', T2: '' })
  const [showCustom, setShowCustom] = useState(false)
  const [tab, setTab] = useState<'workspace' | 'plain' | 'log'>('workspace')
  const [playing, setPlaying] = useState(false)
  const [busy, setBusy] = useState(false)
  const [liveState, setLiveState] = useState<LiveLabState | null>(null)
  const [liveErr, setLiveErr] = useState<string | null>(null)
  const [liveLevels, setLiveLevels] = useState<{ T1: Level; T2: Level }>({ T1: SCRIPTS[0].level, T2: SCRIPTS[0].level })
  const liveIdRef = useRef<string | null>(null)

  if (!lab.current) { lab.current = new TxLab(); lab.current.onUpdate = bump }

  const initLiveLab = useCallback(async (idx: number) => {
    setBusy(true)
    setLiveErr(null)
    try {
      const lv = SCRIPTS[idx].level
      setLiveLevels({ T1: lv, T2: lv })
      if (liveIdRef.current) {
        try {
          const st = await live.concurrency.resetLab(liveIdRef.current)
          setLiveState(st)
          setPc(0)
          return
        } catch {
          liveIdRef.current = null
        }
      }
      const st = await live.concurrency.createLab()
      liveIdRef.current = st.id
      setLiveState(st)
      setPc(0)
    } catch (e: any) {
      setLiveErr(e instanceof OfflineError ? `${e.message} Start the backend with: cd backend && uv run uvicorn app.main:app --port ${new URL(API_URL).port || 8000}` : (e?.message || 'Could not reach PostgreSQL.'))
    } finally {
      setBusy(false)
    }
  }, [])

  useEffect(() => {
    if (!IS_LIVE) return
    return () => {
      const id = liveIdRef.current
      liveIdRef.current = null
      if (id) live.concurrency.deleteLab(id).catch(() => {})
    }
  }, [])

  const reset = async (i = si) => {
    if (IS_LIVE) {
      await initLiveLab(i)
      return
    }
    const l = new TxLab()
    l.onUpdate = bump
    l.setLevel('T1', SCRIPTS[i].level); l.setLevel('T2', SCRIPTS[i].level)
    lab.current = l
    setPc(0)
    bump()
  }

  useEffect(() => { reset(si) }, [si])

  const anyLiveWaiting = IS_LIVE && !!liveState && (liveState.tx.T1.status === 'waiting' || liveState.tx.T2.status === 'waiting')
  useEffect(() => {
    if (!anyLiveWaiting || !liveIdRef.current) return
    const id = liveIdRef.current
    const timer = setInterval(async () => {
      try {
        const st = await live.concurrency.getLab(id)
        setLiveState(st)
      } catch { /* ignore transient poll failure */ }
    }, 350)
    return () => clearInterval(timer)
  }, [anyLiveWaiting])

  const logList: StepOut[] = IS_LIVE ? ((liveState?.log as StepOut[]) ?? []) : lab.current.log

  const levelOf = (tx: 'T1' | 'T2'): Level => {
    if (!IS_LIVE) return lab.current.tx[tx].level
    const side = liveState?.tx[tx]
    return side && (side.status === 'active' || side.status === 'waiting') ? side.level : liveLevels[tx]
  }

  const setLevel = (tx: 'T1' | 'T2', lv: Level) => {
    if (IS_LIVE) { setLiveLevels(prev => ({ ...prev, [tx]: lv })); return }
    lab.current.setLevel(tx, lv)
    bump()
  }

  const execOne = async (tx: 'T1' | 'T2', rawStmt: string) => {
    const stmt = rawStmt === 'BEGIN' ? `BEGIN ISOLATION LEVEL ${levelOf(tx)}` : rawStmt
    if (!IS_LIVE) {
      lab.current.run(tx, stmt)
      bump()
      return
    }
    const id = liveIdRef.current
    if (!id) return
    const otherTx = tx === 'T1' ? 'T2' : 'T1'
    const otherWasWaiting = liveState?.tx[otherTx]?.status === 'waiting'
    setBusy(true)
    try {
      const res = await live.concurrency.runLab(id, tx, stmt)
      setLiveState(res.state)
      if (otherWasWaiting) {
        await new Promise(r => setTimeout(r, 120))
        const fresh = await live.concurrency.getLab(id)
        setLiveState(fresh)
      }
    } catch (e: any) {
      setLiveErr(e?.message || 'Failed to run statement')
    } finally {
      setBusy(false)
    }
  }

  const step = async () => {
    if (pc >= script.steps.length || busy) return
    const [tx, s] = script.steps[pc]
    setPc(pc + 1)
    await execOne(tx, s)
  }

  const play = async () => {
    setPlaying(true)
    try {
      for (let i = pc; i < script.steps.length; i++) {
        const [tx, s] = script.steps[i]
        setPc(i + 1)
        await execOne(tx, s)
        await new Promise(r => setTimeout(r, IS_LIVE ? 650 : 900))
      }
    } finally {
      setPlaying(false)
    }
  }

  const locksMap = useMemo(() => {
    if (!IS_LIVE) return lab.current.locks
    const m = new Map<string, 'T1' | 'T2'>()
    for (const l of liveState?.locks ?? []) {
      if (l.tx) m.set(`${l.table}:${l.key}`, l.tx)
    }
    return m
  }, [IS_LIVE, liveState, lab.current.locks.size, logList.length, pc])

  const hl = useMemo(() => {
    const h: Record<string, { kind: any; by?: string }> = {}
    const last = logList.at(-1)
    last?.touched?.forEach(t => t.keys.forEach(k => (h[hlKey(t.table, k)] = { kind: t.kind === 'lock' ? 'lock' : t.kind, by: last.tx })))
    for (const [k, holder] of locksMap) { const [t, id] = k.split(':'); h[hlKey(t, isNaN(+id) ? id : +id)] = { kind: 'lock', by: holder } }
    return h
  }, [logList, locksMap, pc])

  const tables: TableData[] = useMemo(() => {
    if (IS_LIVE) {
      const byName = Object.fromEntries((liveState?.tables ?? []).map(t => [t.name, t]))
      return TABLE_NAMES.filter(n => byName[n]).map(n => {
        const tb = byName[n]
        return { name: n, columns: tb.columns.map((c, i) => ({ name: c, type: '', pk: c === tb.pk || i === 0 })), rows: tb.rows, indexes: [] }
      })
    }
    return TABLE_NAMES.map(n => {
      const tb = lab.current.table(n)
      return { name: n, columns: tb.cols.map((c, i) => ({ name: c, type: '', pk: i === 0 })), rows: lab.current.committedRows(n), indexes: [] }
    })
  }, [IS_LIVE, liveState, logList.length, pc])

  const focus = tables.length
    ? [tables.find(t => t.name === script.table) ?? tables[0], ...tables.filter(t => t.name !== (tables.find(x => x.name === script.table) ?? tables[0]).name)]
    : []

  const txView = (n: 'T1' | 'T2') => {
    if (!IS_LIVE) return lab.current.tx[n]
    const s = liveState?.tx[n]
    return {
      name: n,
      status: s?.status ?? 'idle',
      xid: s?.xid ?? null,
      level: levelOf(n),
      waitingOn: s?.waitingOn ?? null,
    }
  }
  const waitEdge = (['T1', 'T2'] as const).map(txView).find(t => t.status === 'waiting')
  const latestPlain = logList.length ? plainTx(logList[logList.length - 1]) : null

  if (IS_LIVE && liveErr && !liveState) {
    return (
      <Panel>
        <div className="coming">
          <span className="dot" style={{ width: 14, height: 14, background: 'var(--coral)' }} />
          <span className="kicker">live backend · concurrency lab</span>
          <h2>PostgreSQL isn't available</h2>
          <p>{liveErr}</p>
          <pre className="plan code" style={{ textAlign: 'left', userSelect: 'all' }}>docker compose --profile core up -d --wait postgres</pre>
          <button onClick={() => initLiveLab(si)} disabled={busy}><Icon n="refresh" />{busy ? 'Connecting…' : 'Check again'}</button>
        </div>
      </Panel>
    )
  }

  return (
    <div className="stack">
      <Panel
        kicker="scenario"
        title="Pick a race, then step through it"
        right={
          <div className="row">
            {IS_LIVE ? <LiveBadge /> : <Sim>engine simulated</Sim>}
            <span className="tpill mono">step {Math.min(pc, script.steps.length)} / {script.steps.length}</span>
            <button onClick={() => reset()} disabled={playing || busy}><Icon n="restart_alt" />Reset</button>
            <button onClick={step} disabled={playing || busy || pc >= script.steps.length}><Icon n="skip_next" />Next step</button>
            <button className="primary" onClick={play} disabled={playing || busy || pc >= script.steps.length}><Icon n="play_arrow" />Play</button>
          </div>
        }
      >
        <div className="row" style={{ marginBottom: 12 }}>
          {SCRIPTS.map((s, i) => <button key={s.name} className={'chip' + (i === si ? ' on' : '')} onClick={() => !playing && !busy && setSi(i)}>{s.name}</button>)}
        </div>
        <div className="note">{script.lesson}</div>
        {latestPlain && (
          <div className="inshort" style={{ marginTop: 12, marginBottom: 0 }}>
            <div className="kicker" style={{ marginBottom: 3 }}>Latest event · step {logList.length}</div>
            {latestPlain.text}
          </div>
        )}
        {liveErr && <div className="errbox" style={{ marginTop: 10 }}><Icon n="error" /><span>{liveErr}</span></div>}
      </Panel>

      <Tabs
        value={tab}
        onChange={setTab}
        items={[
          { id: 'workspace', label: 'Transactions & live locks', icon: 'sync_alt', badge: locksMap.size || undefined },
          { id: 'plain', label: 'Step-by-step explanation', icon: 'record_voice_over', badge: logList.length || undefined },
          { id: 'log', label: 'SQL statement log', icon: 'terminal', badge: logList.length || undefined },
        ]}
        right={
          tab === 'workspace' && (
            <button type="button" className={'chip' + (showCustom ? ' on' : '')} onClick={() => setShowCustom(v => !v)}>
              <Icon n="edit_note" style={{ fontSize: 16 }} />
              {showCustom ? 'Hide custom SQL' : 'Run custom SQL'}
            </button>
          )
        }
      />

      {tab === 'workspace' && (
        <>
          <div className="lab2">
            {(['T1', 'T2'] as const).map(n => {
              const t = txView(n)
              const mine = script.steps.map((s, i) => ({ s, i })).filter(x => x.s[0] === n)
              return (
                <div className="lane" key={n}>
                  <div className="lane-h">
                    <b className="mono" style={{ fontSize: 15 }}>{n}</b>
                    <span className={'stpill st-' + t.status}>{t.status}{t.xid ? ` · xid ${t.xid}` : ''}</span>
                    <span className="grow" />
                    <select value={t.level} onChange={e => setLevel(n, e.target.value as Level)} disabled={t.status === 'active' || t.status === 'waiting'} aria-label={`${n} isolation level`}>
                      {LEVELS.map(l => <option key={l}>{l}</option>)}
                    </select>
                  </div>
                  <ul className="stmts">
                    {mine.map(({ s, i }) => (
                      <li key={i} className={i < pc ? 'done' : i === pc ? 'next' : ''}>
                        <Icon n={i < pc ? 'check' : i === pc ? 'arrow_right' : 'more_horiz'} style={{ fontSize: 16 }} />
                        <span>{s[1]}</span>
                      </li>
                    ))}
                  </ul>
                  {t.status === 'waiting' && (
                    <div className="pb" style={{ paddingTop: 0 }}>
                      <div className="note" style={{ borderColor: 'var(--gold)' }}>
                        <b>Blocked</b> on a row lock held by {t.waitingOn || (n === 'T1' ? 'T2' : 'T1')}. Resumes as soon as {t.waitingOn || (n === 'T1' ? 'T2' : 'T1')} commits or rolls back.
                      </div>
                    </div>
                  )}
                  {showCustom && (
                    <>
                      <div className="editor-wrap">
                        <QueryEditor path={`lab-${n}`} lang="sql" height={72} value={free[n]} onChange={v => setFree(f => ({ ...f, [n]: v }))} onRun={q => { if (q.trim() && !busy) execOne(n, q) }} />
                      </div>
                      <div className="edbar">
                        <button disabled={busy || playing} onClick={() => { if (free[n].trim()) execOne(n, free[n]) }}><Icon n="play_arrow" />Run in {n}</button>
                        <span className="faint" style={{ fontSize: 12 }}>Runs inside {n}'s open transaction</span>
                      </div>
                    </>
                  )}
                </div>
              )
            })}
          </div>

          <div className="lab2">
            <Panel kicker="data" title={`Committed rows · ${script.table}`}>
              <Tables key={script.table} tables={focus} hl={hl} compact defaultSingle />
            </Panel>
            <Panel kicker="locks" title="Who waits for whom">
              <svg viewBox="0 0 360 120" width="100%" style={{ maxWidth: 400, maxHeight: 130, display: 'block', margin: '8px auto' }} role="img" aria-label="Lock wait graph">
                {(['T1', 'T2'] as const).map((n, i) => {
                  const t = txView(n), x = 70 + i * 220
                  const c = t.status === 'waiting' ? 'var(--gold)' : t.status === 'aborted' ? 'var(--coral)' : t.status === 'committed' ? 'var(--mint)' : 'var(--lilac)'
                  return <g key={n}><circle cx={x} cy={60} r={32} fill="var(--panel2)" stroke={c} strokeWidth={2.2} /><text x={x} y={60} textAnchor="middle" dominantBaseline="central" style={{ fill: 'var(--ink)', fontFamily: 'var(--mono)', fontSize: 14.5 }}>{n}</text></g>
                })}
                {waitEdge && (() => {
                  const from = waitEdge.name === 'T1' ? 104 : 256, to = waitEdge.name === 'T1' ? 254 : 106
                  return <g><line x1={from} y1={60} x2={to} y2={60} stroke="var(--gold)" strokeWidth={2.5} markerEnd="url(#wa)" /><text x={180} y={44} textAnchor="middle" style={{ fill: 'var(--gold)', fontSize: 12.5 }}>waits for</text></g>
                })()}
                <defs><marker id="wa" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="var(--gold)" /></marker></defs>
              </svg>
              <div className="faint mono" style={{ fontSize: 12, textAlign: 'center', marginTop: 8 }}>
                {locksMap.size ? [...locksMap].map(([k, h]) => `${h} holds ${k}`).join('  ·  ') : 'No row locks currently held'}
              </div>
            </Panel>
          </div>
        </>
      )}

      {tab === 'plain' && (
        <Panel kicker="explained" title="Every step in plain words" right={<Icon n="record_voice_over" style={{ color: 'var(--lilac)' }} />}>
          <PlainList items={logList.map(plainTx)} empty="Press Next step above and each transaction event is explained here in everyday language." />
          {pc >= script.steps.length && logList.length > 0 && (
            <div className="inshort" style={{ marginTop: 14, marginBottom: 0 }}>
              <div className="kicker" style={{ marginBottom: 4 }}>What this shows</div>
              {script.lesson}
            </div>
          )}
        </Panel>
      )}

      {tab === 'log' && (
        <Panel kicker="timeline" title="SQL statement log">
          <div className="stack" style={{ gap: 8 }}>
            {logList.length === 0 && <div className="empty">Press Next step or Play to run the race.</div>}
            {logList.map((l: StepOut, i) => (
              <div key={i} className={'logl ' + l.status}>
                <b style={{ color: l.tx === 'T1' ? 'var(--lilac)' : 'var(--sky)' }}>{l.tx}</b>
                <div>
                  <div>{l.stmt}</div>
                  <div className={l.status === 'error' ? '' : 'muted'} style={{ color: l.status === 'error' ? 'var(--coral)' : l.status === 'waiting' ? 'var(--gold)' : l.status === 'resumed' ? 'var(--mint)' : undefined }}>→ {l.message}</div>
                </div>
              </div>
            ))}
          </div>
        </Panel>
      )}
    </div>
  )
}
