import { useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { TxLab, type Level, type StepOut } from '../data/mock/txlab'
import { Tables } from '../views/DataView'
import { QueryEditor } from '../editor/QueryEditor'
import { hlKey } from '../store'
import { Icon, Panel, Sim } from '../ui'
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

export function Concurrency() {
  const [si, setSi] = useState(0)
  const script = SCRIPTS[si]
  const lab = useRef<TxLab>(null as any)
  const [, bump] = useReducer(x => x + 1, 0)
  const [pc, setPc] = useState(0)
  const [free, setFree] = useState({ T1: '', T2: '' })
  const [playing, setPlaying] = useState(false)
  const logBox = useRef<HTMLDivElement>(null)
  const plainBox = useRef<HTMLDivElement>(null)

  const reset = (i = si) => {
    const l = new TxLab()
    l.onUpdate = bump
    l.setLevel('T1', SCRIPTS[i].level); l.setLevel('T2', SCRIPTS[i].level)
    lab.current = l
    setPc(0)
    bump()
  }
  if (!lab.current) { lab.current = new TxLab(); lab.current.onUpdate = bump }
  useEffect(() => { reset(si) }, [si])
  useEffect(() => { for (const b of [logBox.current, plainBox.current]) if (b) b.scrollTop = b.scrollHeight }, [lab.current.log.length])

  const L = lab.current
  const step = () => {
    if (pc >= script.steps.length) return
    const [tx, s] = script.steps[pc]
    const stmt = s === 'BEGIN' ? `BEGIN ISOLATION LEVEL ${L.tx[tx].level}` : s
    L.run(tx, stmt)
    setPc(pc + 1)
  }
  const play = async () => {
    setPlaying(true)
    for (let i = pc; i < script.steps.length; i++) {
      const [tx, s] = script.steps[i]
      L.run(tx, s === 'BEGIN' ? `BEGIN ISOLATION LEVEL ${L.tx[tx].level}` : s)
      setPc(i + 1)
      await new Promise(r => setTimeout(r, 900))
    }
    setPlaying(false)
  }

  const hl = useMemo(() => {
    const h: Record<string, { kind: any; by?: string }> = {}
    const last = L.log.at(-1)
    last?.touched?.forEach(t => t.keys.forEach(k => (h[hlKey(t.table, k)] = { kind: t.kind === 'lock' ? 'lock' : t.kind, by: last.tx })))
    for (const [k, holder] of L.locks) { const [t, id] = k.split(':'); h[hlKey(t, isNaN(+id) ? id : +id)] = { kind: 'lock', by: holder } }
    return h
  }, [L.log.length, L.locks.size, pc])

  const tables: TableData[] = ['accounts', 'products', 'doctors', 'customers'].map(n => {
    const tb = L.table(n)
    return { name: n, columns: tb.cols.map((c, i) => ({ name: c, type: '', pk: i === 0 })), rows: L.committedRows(n), indexes: [] }
  })
  const focus = [tables.find(t => t.name === script.table)!, ...tables.filter(t => t.name !== script.table)]
  const waitEdge = (['T1', 'T2'] as const).map(n => L.tx[n]).find(t => t.status === 'waiting')

  return (
    <div className="stack">
      <Panel kicker="scenario" title="Pick a race, then step through it"
        right={<div className="row"><button onClick={() => reset()} disabled={playing}><Icon n="restart_alt" />Reset</button><button onClick={step} disabled={playing || pc >= script.steps.length}><Icon n="skip_next" />Next step</button><button className="primary" onClick={play} disabled={playing || pc >= script.steps.length}><Icon n="play_arrow" />Play</button></div>}>
        <div className="row" style={{ marginBottom: 10 }}>
          {SCRIPTS.map((s, i) => <button key={s.name} className={'chip' + (i === si ? ' on' : '')} onClick={() => !playing && setSi(i)}>{s.name}</button>)}
        </div>
        <div className="note">{script.lesson}</div>
      </Panel>

      <div className="lab2">
        {(['T1', 'T2'] as const).map(n => {
          const t = L.tx[n]
          const mine = script.steps.map((s, i) => ({ s, i })).filter(x => x.s[0] === n)
          return (
            <div className="lane" key={n}>
              <div className="lane-h">
                <b className="mono">{n}</b>
                <span className={'stpill st-' + t.status}>{t.status}{t.xid ? ` · xid ${t.xid}` : ''}</span>
                <span className="grow" />
                <select value={t.level} onChange={e => { L.setLevel(n, e.target.value as Level); bump() }} disabled={t.status === 'active' || t.status === 'waiting'} aria-label={`${n} isolation level`}>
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
              {t.status === 'waiting' && <div className="pb" style={{ paddingTop: 0 }}><div className="note" style={{ borderColor: 'var(--gold)' }}><b>Blocked</b> on a row lock held by {t.waitingOn}. Runs as soon as {t.waitingOn} commits or rolls back.</div></div>}
              <div className="editor-wrap">
                <QueryEditor path={`lab-${n}`} lang="sql" height={64} value={free[n]} onChange={v => setFree(f => ({ ...f, [n]: v }))} onRun={q => { L.run(n, q); bump() }} />
              </div>
              <div className="edbar">
                <button onClick={() => { if (free[n].trim()) L.run(n, free[n]) }}><Icon n="play_arrow" />Run in {n}</button>
                <span className="faint" style={{ fontSize: 12 }}>Your own statement, inside {n}'s transaction</span>
              </div>
            </div>
          )
        })}
      </div>

      <div className="lab2">
        <Panel kicker="data" title="Committed rows and live locks" right={<Sim>engine simulated</Sim>}>
          <Tables tables={focus} hl={hl} compact />
        </Panel>
        <div className="stack">
          <Panel kicker="locks" title="Who waits for whom">
            <svg viewBox="0 0 360 110" width="100%" style={{ maxWidth: 380, maxHeight: 120, display: 'block', margin: '0 auto' }} role="img" aria-label="Lock wait graph">
              {(['T1', 'T2'] as const).map((n, i) => {
                const t = L.tx[n], x = 70 + i * 220
                const c = t.status === 'waiting' ? 'var(--gold)' : t.status === 'aborted' ? 'var(--coral)' : t.status === 'committed' ? 'var(--mint)' : 'var(--lilac)'
                return <g key={n}><circle cx={x} cy={55} r={30} fill="var(--panel2)" stroke={c} strokeWidth={2} /><text x={x} y={55} textAnchor="middle" dominantBaseline="central" style={{ fill: 'var(--ink)', fontFamily: 'var(--mono)', fontSize: 14 }}>{n}</text></g>
              })}
              {waitEdge && (() => {
                const from = waitEdge.name === 'T1' ? 100 : 260, to = waitEdge.name === 'T1' ? 258 : 102
                return <g><line x1={from} y1={55} x2={to} y2={55} stroke="var(--gold)" strokeWidth={2.5} markerEnd="url(#wa)" /><text x={180} y={42} textAnchor="middle" style={{ fill: 'var(--gold)', fontSize: 12 }}>waits for</text></g>
              })()}
              <defs><marker id="wa" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="var(--gold)" /></marker></defs>
            </svg>
            <div className="faint mono" style={{ fontSize: 11.5 }}>{L.locks.size ? [...L.locks].map(([k, h]) => `${h} holds ${k}`).join(' · ') : 'No row locks held'}</div>
          </Panel>
          <Panel kicker="explained" title="In plain words" right={<Icon n="record_voice_over" style={{ color: 'var(--lilac)' }} />}>
            <div ref={plainBox} style={{ maxHeight: 360, overflow: 'auto' }}>
              <PlainList items={L.log.map(plainTx)} empty="Press Next step and each statement is explained here in everyday language." />
              {pc >= script.steps.length && L.log.length > 0 && <div className="inshort" style={{ marginTop: 10, marginBottom: 0 }}><div className="kicker" style={{ marginBottom: 4 }}>What this shows</div>{script.lesson}</div>}
            </div>
          </Panel>
          <Panel kicker="timeline" title="Statement log">
            <div className="stack" ref={logBox} style={{ gap: 6, maxHeight: 330, overflow: 'auto' }}>
              {L.log.length === 0 && <div className="empty">Press Next step or Play.</div>}
              {L.log.map((l: StepOut, i) => (
                <div key={i} className={'logl ' + l.status}>
                  <b style={{ color: l.tx === 'T1' ? 'var(--lilac)' : 'var(--sky)' }}>{l.tx}</b>
                  <div><div>{l.stmt}</div><div className={l.status === 'error' ? '' : 'muted'} style={{ color: l.status === 'error' ? 'var(--coral)' : l.status === 'waiting' ? 'var(--gold)' : l.status === 'resumed' ? 'var(--mint)' : undefined }}>→ {l.message}</div></div>
                </div>
              ))}
            </div>
          </Panel>
        </div>
      </div>
    </div>
  )
}
