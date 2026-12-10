import { useEffect, useReducer, useRef, useState } from 'react'
import { motion } from 'framer-motion'
import { pg } from '../data/engines'
import type { Change } from '../data/mock/pg'
import { useStore } from '../store'
import { Icon, Metric, Panel, Sim } from '../ui'

type Mode = 'native' | 'debezium'
interface Ev { parkedAt?: number; parkedMs?: number; id: number; op: 'c' | 'u' | 'd'; table: string; before: any; after: any; tx: number; lsn: number; bytes: number; t0: number; pos: number; off?: number; dup?: boolean; done?: boolean }
const STAGES: Record<Mode, { name: string; sub: (s: any) => string }[]> = {
  debezium: [
    { name: 'PostgreSQL table', sub: () => 'shop.public' },
    { name: 'WAL', sub: s => 'LSN ' + hex(s.lsn) },
    { name: 'Replication slot', sub: s => `debezium · lag ${s.slotLag} B` },
    { name: 'Debezium', sub: s => (s.conn ? 'connector running' : 'connector paused') },
    { name: 'Redpanda topic', sub: s => `offset ${s.off}` },
    { name: 'Sink consumer', sub: s => (s.cons ? 'running' : 'stopped') },
    { name: 'MongoDB read model', sub: s => `${s.sinkCount} docs` },
  ],
  native: [
    { name: 'PostgreSQL table', sub: () => 'shop.public' },
    { name: 'WAL', sub: s => 'LSN ' + hex(s.lsn) },
    { name: 'Replication slot', sub: s => `pgoutput · lag ${s.slotLag} B` },
    { name: 'Backend consumer', sub: s => (s.conn ? 'psycopg replication conn' : 'paused') },
  ],
}
const hex = (n: number) => '0/' + n.toString(16).toUpperCase()
const XY = (mode: Mode, i: number) => (mode === 'native' ? [80 + i * 170, 70] : i < 4 ? [80 + i * 165, 55] : [80 + (6 - i) * 165 + 165, 175])
const EXERCISES = [
  ['stream', 'Stream one change end to end'],
  ['rollback', 'Roll back a transaction: the trigger fires, the WAL feed stays empty'],
  ['multi', 'Send a 3-row transaction and see it arrive as one group'],
  ['slot', 'Pause the connector, make changes, watch slot lag grow, then resume'],
  ['topic', 'Stop the consumer and watch topic lag, then start it'],
  ['delete', 'DELETE a row and see the tombstone'],
  ['dup', 'Restart the connector and see the sink ignore duplicates'],
] as const

export function Cdc() {
  const [mode, setMode] = useState<Mode>('debezium')
  const [, bump] = useReducer(x => x + 1, 0)
  const S = useRef({ lsn: 0x16b3a28, off: 41, conn: true, cons: true, slotLag: 0, sinkCount: 0, tx: 900, seq: 0, lag: null as number | null })
  const evs = useRef<Ev[]>([])
  const sink = useRef(new Map<string, any>())
  const delivered = useRef<Ev[]>([])
  const [trig, setTrig] = useState<{ t: string; rb?: boolean }[]>([])
  const [wal, setWal] = useState<string[]>([])
  const [env, setEnv] = useState<any>(null)
  const [sinkLog, setSinkLog] = useState<string[]>([])
  const [done, setDone] = useState<Set<string>>(new Set())
  const [sql, setSql] = useState('UPDATE products SET stock = stock + 5 WHERE id = 14')
  const [err, setErr] = useState('')
  const modeRef = useRef(mode); modeRef.current = mode
  const refresh = useStore(s => s.refresh)
  const tick = (k: string) => setDone(d => new Set(d).add(k))
  const last = (n: number) => (modeRef.current === 'native' ? 3 : 6) >= n

  useEffect(() => {
    sink.current = new Map(pg.rows('products').map(r => [`products:${r.id}`, { ...r }]))
    S.current.sinkCount = sink.current.size
    bump()
    return pg.onChange(changes => {
      const tx = ++S.current.tx
      changes.forEach(c => ingest(c, tx))
      if (changes.length >= 3) tick('multi')
    })
  }, [])

  const ingest = (c: Change, tx: number) => {
    const bytes = c.op === 'd' ? 64 : c.op === 'c' ? 128 : 96
    S.current.lsn += bytes
    const e: Ev = { id: ++S.current.seq, op: c.op, table: c.table, before: c.before, after: c.after, tx, lsn: S.current.lsn, bytes, t0: Date.now(), pos: 0 }
    const key = (c.after ?? c.before)?.id
    setTrig(t => [{ t: `tx ${tx} · ${c.op === 'c' ? 'INSERT' : c.op === 'u' ? 'UPDATE' : 'DELETE'} ${c.table} id=${key}` }, ...t].slice(0, 8))
    setWal(w => [`${hex(e.lsn)} · tx ${tx} · ${c.op} ${c.table} id=${key}`, ...w].slice(0, 8))
    evs.current.push(e)
    flow(e)
  }

  const move = async (e: Ev, to: number) => { while (e.pos < to) { e.pos++; bump(); await new Promise(r => setTimeout(r, 420)) } }
  const flow = async (e: Ev) => {
    await move(e, 2)
    if (!S.current.conn) { S.current.slotLag += e.bytes; e.parkedAt = Date.now(); bump(); return }
    if (modeRef.current === 'native') { await move(e, 3); deliver(e); return }
    await toTopic(e)
  }
  const toTopic = async (e: Ev) => {
    await move(e, 4)
    e.off = ++S.current.off; bump()
    if (!S.current.cons) { e.parkedAt = Date.now(); return }
    await toSink(e)
  }
  const toSink = async (e: Ev) => { await move(e, 6); deliver(e) }
  const deliver = (e: Ev) => {
    e.done = true
    const key = `${e.table}:${(e.after ?? e.before).id}`
    const already = delivered.current.some(d => d.lsn === e.lsn)
    if (e.op === 'd') sink.current.delete(key)
    else sink.current.set(key, { ...e.after })
    S.current.sinkCount = sink.current.size
    S.current.lag = Math.round((modeRef.current === 'native' ? 6 : 45) + Math.random() * (modeRef.current === 'native' ? 8 : 60) + (e.parkedMs ?? 0))
    if (!already) delivered.current.push(e)
    setSinkLog(l => [(e.dup || already) ? `duplicate of LSN ${hex(e.lsn)} ignored: upsert by key ${key} is idempotent` : e.op === 'd' ? `delete ${key}, then a tombstone (key, null) so log compaction drops it` : `upsert ${key}`, ...l].slice(0, 8))
    setEnv({ before: e.before, after: e.after, source: { connector: 'postgresql', db: 'shop', schema: 'public', table: e.table, txId: e.tx, lsn: e.lsn }, op: e.op, ts_ms: e.t0, ...(modeRef.current === 'debezium' ? { kafka: { topic: `shop.public.${e.table}`, partition: 0, offset: e.off } } : {}) })
    tick('stream'); if (e.op === 'd') tick('delete'); if (e.dup || already) tick('dup')
    evs.current = evs.current.filter(x => x !== e)
    bump()
  }

  const toggleConn = async () => {
    const was = S.current.conn
    S.current.conn = !was; bump()
    if (!was) {
      if (S.current.slotLag > 0) tick('slot')
      const parked = evs.current.filter(e => e.pos === 2)
      parked.forEach(e => { e.parkedMs = (e.parkedMs ?? 0) + Date.now() - (e.parkedAt ?? Date.now()) })
      S.current.slotLag = 0
      for (const e of parked) { if (modeRef.current === 'native') { await move(e, 3); deliver(e) } else await toTopic(e) }
    }
  }
  const toggleCons = async () => {
    const was = S.current.cons
    S.current.cons = !was; bump()
    if (!was) {
      const parked = evs.current.filter(e => e.pos === 4)
      parked.forEach(e => { e.parkedMs = (e.parkedMs ?? 0) + Date.now() - (e.parkedAt ?? Date.now()) })
      if (parked.length) tick('topic')
      for (const e of parked) await toSink(e)
    }
  }
  const run = (q: string) => {
    setErr('')
    const out = pg.execute(q)
    const e = out.find(x => x.type === 'error') as any
    if (e) setErr(e.message)
    refresh('pg')
  }
  const rollback = () => {
    const tx = ++S.current.tx
    setTrig(t => [{ t: `tx ${tx} · UPDATE products id=12 price → 0`, rb: true }, ...t].slice(0, 8))
    setTimeout(() => { setTrig(t => t.map((x, i) => (i === 0 ? { ...x, t: x.t + '  (rolled back)' } : x))); tick('rollback') }, 900)
  }
  const restartConnector = () => {
    const recent = delivered.current.slice(-2)
    if (!recent.length) { setErr('Send a change first, then restart the connector.'); return }
    setErr('')
    recent.forEach(d => { const e: Ev = { ...d, id: ++S.current.seq, pos: 2, dup: true, done: false, t0: Date.now() }; evs.current.push(e); modeRef.current === 'native' ? move(e, 3).then(() => deliver(e)) : toTopic(e) })
  }

  const st = { ...S.current }
  const stages = STAGES[mode]
  const parkedTopic = evs.current.filter(e => e.pos === 4 && e.off && !S.current.cons).length
  return (
    <div className="stack">
      <Panel kicker="change data capture" title="Follow a change from a table to another system" right={<div className="row"><Sim>pipeline simulated</Sim><div className="seg"><button className={mode === 'native' ? 'on' : ''} onClick={() => setMode('native')}>Level 1 · native</button><button className={mode === 'debezium' ? 'on' : ''} onClick={() => setMode('debezium')}>Level 2 · Debezium</button></div></div>}>
        <p className="muted" style={{ margin: '0 0 10px', fontSize: 13 }}>
          {mode === 'native' ? 'Level 1: the backend opens a logical replication slot and reads decoded WAL directly. No extra containers.' : 'Level 2: Debezium reads the slot and publishes each change to a Redpanda (Kafka) topic. A sink consumer keeps a MongoDB read model in sync.'}
          {' '}These changes really run on the sandbox PostgreSQL data.
        </p>
        <div className="row" style={{ marginBottom: 8 }}>
          <button onClick={() => run('UPDATE products SET stock = stock - 1 WHERE id = 11')}><Icon n="edit" />UPDATE stock</button>
          <button onClick={() => run("INSERT INTO orders (cust_id, prod_id, qty, created_at) VALUES (3, 11, 1, '2026-12-10')")}><Icon n="add" />INSERT order</button>
          <button onClick={() => { const id = Math.max(...pg.rows('orders').map(r => r.id)); run(`DELETE FROM orders WHERE id = ${id}`) }}><Icon n="delete" />DELETE last order</button>
          <button onClick={() => run('UPDATE products SET stock = stock + 1 WHERE id IN (11, 12, 13)')}><Icon n="stacks" />3-row transaction</button>
          <button onClick={rollback}><Icon n="undo" />Rolled-back tx</button>
        </div>
        <div className="row">
          <button onClick={toggleConn} style={!st.conn ? { borderColor: 'var(--gold)', color: 'var(--gold)' } : undefined}><Icon n={st.conn ? 'pause' : 'play_arrow'} />{st.conn ? (mode === 'native' ? 'Pause consumer' : 'Pause connector') : 'Resume'}</button>
          {mode === 'debezium' && <button onClick={toggleCons} style={!st.cons ? { borderColor: 'var(--gold)', color: 'var(--gold)' } : undefined}><Icon n={st.cons ? 'stop' : 'play_arrow'} />{st.cons ? 'Stop sink consumer' : 'Start sink consumer'}</button>}
          <button onClick={restartConnector}><Icon n="replay" />Restart {mode === 'native' ? 'consumer' : 'connector'} (at-least-once)</button>
          <span className="grow" />
          <input type="text" value={sql} onChange={e => setSql(e.target.value)} style={{ minWidth: 260, flex: 1, fontFamily: 'var(--mono)', fontSize: 12 }} aria-label="SQL to run" onKeyDown={e => e.key === 'Enter' && run(sql)} />
          <button className="primary" onClick={() => run(sql)}><Icon n="play_arrow" />Run SQL</button>
        </div>
        {err && <div className="errbox" style={{ marginTop: 8 }}><Icon n="error" />{err}</div>}
      </Panel>

      <div className="metrics" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))' }}>
        <Metric keyM label="Slot lag (WAL retained)" value={`${st.slotLag} B`} icon="database" />
        {mode === 'debezium' && <Metric label="Topic lag" value={`${parkedTopic} msgs`} icon="stacks" />}
        <Metric label="End-to-end lag (simulated)" value={st.lag == null ? '—' : `${st.lag} ms`} icon="timer" />
        <Metric label={mode === 'debezium' ? 'Read model docs' : 'Rows applied'} value={st.sinkCount} icon="inventory_2" />
      </div>

      <Panel kicker="pipeline" title={mode === 'native' ? 'Postgres → slot → your consumer' : 'Postgres → Debezium → Redpanda → MongoDB'}>
        <svg viewBox={`0 0 680 ${mode === 'native' ? 140 : 230}`} width="100%" style={{ maxWidth: 860, display: 'block', margin: '0 auto' }} role="img" aria-label="CDC pipeline">
          {stages.slice(0, -1).map((_, i) => { const [x1, y1] = XY(mode, i), [x2, y2] = XY(mode, i + 1); return <line key={i} x1={x1} y1={y1} x2={x2} y2={y2} stroke="var(--line2)" strokeDasharray="5 5" strokeWidth={1.4} /> })}
          {stages.map((s, i) => {
            const [x, y] = XY(mode, i)
            const bad = (i === 3 && !st.conn) || (mode === 'native' && i === 3 && !st.conn) || (i === 5 && !st.cons)
            return (
              <g key={s.name}>
                <rect x={x - 70} y={y - 27} width={140} height={54} rx={10} fill="var(--panel2)" stroke={bad ? 'var(--coral)' : i === 0 ? 'var(--mint)' : i === stages.length - 1 ? 'var(--sky)' : 'var(--line2)'} strokeDasharray={bad ? '5 3' : undefined} strokeWidth={1.4} />
                <text x={x} y={y - 5} textAnchor="middle" style={{ fill: 'var(--ink)', fontSize: 12.5, fontWeight: 600 }}>{s.name}</text>
                <text x={x} y={y + 13} textAnchor="middle" style={{ fill: 'var(--faint)', fontSize: 10.5, fontFamily: 'var(--mono)' }}>{s.sub(st)}</text>
              </g>
            )
          })}
          {evs.current.filter(e => e.pos < stages.length).map((e, k) => {
            const [x, y] = XY(mode, Math.min(e.pos, stages.length - 1))
            const c = e.dup ? 'var(--gold)' : e.op === 'd' ? 'var(--coral)' : e.op === 'c' ? 'var(--mint)' : 'var(--lilac)'
            return <motion.circle key={e.id} r={8} fill={c} stroke="var(--bg0)" strokeWidth={2} initial={false} animate={{ cx: x + ((k % 4) - 1.5) * 7, cy: y - 34 }} transition={{ duration: .38, ease: 'easeInOut' }} />
          })}
        </svg>
        <div className="legend"><span><i style={{ background: 'var(--lilac)', borderRadius: '50%' }} />update</span><span><i style={{ background: 'var(--mint)', borderRadius: '50%' }} />insert</span><span><i style={{ background: 'var(--coral)', borderRadius: '50%' }} />delete</span><span><i style={{ background: 'var(--gold)', borderRadius: '50%' }} />redelivered</span></div>
      </Panel>

      <div className="lab2">
        <Panel kicker="trigger-based" title="AFTER ROW trigger feed">
          <ul className="feed">{trig.length ? trig.map((t, i) => <li key={i} className={t.rb && t.t.includes('rolled') ? 'rb' : 'ok'}>{t.t}</li>) : <li className="faint">Fires inside the transaction, even one that later rolls back.</li>}</ul>
        </Panel>
        <Panel kicker="log-based" title="Logical decoding (committed only)">
          <ul className="feed">{wal.length ? wal.map((t, i) => <li key={i} className="ok">{t}</li>) : <li className="faint">Only committed changes appear, in commit order, with their LSN.</li>}</ul>
        </Panel>
      </div>
      <div className="lab2">
        <Panel kicker="envelope" title={mode === 'debezium' ? 'Last Debezium event' : 'Last decoded change'}>
          {env ? <pre className="plan" style={{ maxHeight: 280, overflow: 'auto' }}>{JSON.stringify(env, (k, v) => (k === 'lsn' ? hex(v) : v), 2)}</pre> : <div className="empty">Send a change to see its envelope.</div>}
        </Panel>
        <div className="stack">
          <Panel kicker="sink" title={mode === 'debezium' ? 'Read model writes' : 'Consumer'}>
            <ul className="feed">{sinkLog.length ? sinkLog.map((t, i) => <li key={i} className={t.startsWith('duplicate') ? '' : 'ok'} style={t.startsWith('duplicate') ? { borderColor: 'var(--gold)', color: 'var(--gold)' } : undefined}>{t}</li>) : <li className="faint">Nothing delivered yet.</li>}</ul>
          </Panel>
          <Panel kicker="exercises" title={`${done.size} of ${EXERCISES.length} done`}>
            <div className="stack" style={{ gap: 6 }}>
              {EXERCISES.filter(([k]) => mode === 'debezium' || k !== 'topic').map(([k, t]) => (
                <div key={k} className="row" style={{ gap: 8, fontSize: 13 }}><Icon n={done.has(k) ? 'check_circle' : 'radio_button_unchecked'} style={{ color: done.has(k) ? 'var(--mint)' : 'var(--faint)' }} /><span className={done.has(k) ? '' : 'muted'}>{t}</span></div>
              ))}
            </div>
          </Panel>
        </div>
      </div>
    </div>
  )
}
