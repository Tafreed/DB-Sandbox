import { useEffect, useReducer, useRef, useState } from 'react'
import { motion } from 'framer-motion'
import { IS_LIVE } from '../data/api'
import { API_URL, OfflineError, live } from '../data/live'
import { pg } from '../data/engines'
import type { Change } from '../data/mock/pg'
import { useStore } from '../store'
import { Icon, LiveBadge, Metric, Panel, Sim, Tabs } from '../ui'

type Mode = 'native' | 'debezium'
interface Ev { parkedAt?: number; parkedMs?: number; id: number; op: 'c' | 'u' | 'd'; table: string; before: any; after: any; tx: number; lsn: number | string; bytes: number; t0: number; pos: number; off?: number; dup?: boolean; done?: boolean }

const STAGES: Record<Mode, { name: string; sub: (s: any) => string }[]> = {
  debezium: [
    { name: 'PostgreSQL table', sub: () => IS_LIVE ? 'sb_default' : 'shop.public' },
    { name: 'WAL', sub: s => 'LSN ' + fmtLsn(s.lsn) },
    { name: 'Replication slot', sub: s => `lag ${s.slotLag} B` },
    { name: 'Connector', sub: s => (s.conn ? 'streaming WAL' : 'paused') },
    { name: IS_LIVE ? 'Redis Stream' : 'Redpanda topic', sub: s => `offset ${s.off}` },
    { name: 'Sink consumer', sub: s => (s.cons ? 'running' : 'stopped') },
    { name: 'MongoDB read model', sub: s => `${s.sinkCount} docs` },
  ],
  native: [
    { name: 'PostgreSQL table', sub: () => IS_LIVE ? 'sb_default' : 'shop.public' },
    { name: 'WAL', sub: s => 'LSN ' + fmtLsn(s.lsn) },
    { name: 'Replication slot', sub: s => `test_decoding · ${s.slotLag} B` },
    { name: 'Backend consumer', sub: s => (s.conn ? 'reading slot' : 'paused') },
  ],
}
const fmtLsn = (n: number | string) => (typeof n === 'string' ? n : '0/' + n.toString(16).toUpperCase())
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
  const [mode, setMode] = useState<Mode>('native')
  const [tab, setTab] = useState<'feeds' | 'envelope' | 'exercises'>('feeds')
  const [, bump] = useReducer(x => x + 1, 0)
  const S = useRef({ lsn: (IS_LIVE ? '0/0' : 0x16b3a28) as number | string, off: 0, conn: true, cons: true, slotLag: 0, topicLag: 0, sinkCount: 0, maxOrderId: 111, tx: 900, seq: 0, lag: null as number | null })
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
  const [busy, setBusy] = useState(false)
  const modeRef = useRef(mode); modeRef.current = mode
  const refresh = useStore(s => s.refresh)
  const tick = (k: string) => setDone(d => new Set(d).add(k))

  const applyLiveState = (st: any) => {
    if (!st) return
    S.current.lsn = st.lsn
    S.current.slotLag = st.slotLag
    S.current.topicLag = st.topicLag ?? 0
    S.current.off = st.offset ?? S.current.off
    S.current.sinkCount = st.sinkCount ?? S.current.sinkCount
    S.current.maxOrderId = st.maxOrderId ?? S.current.maxOrderId
    setTrig(st.trig ?? [])
    setWal(st.wal ?? [])
    setSinkLog(st.sinkLog ?? [])
    if (st.envelope) setEnv(st.envelope)
    bump()
  }

  useEffect(() => {
    if (IS_LIVE) {
      live.cdc.state()
        .then(st => applyLiveState(st))
        .catch((e: any) => setErr(e instanceof OfflineError ? `${e.message} Start the backend at ${API_URL}.` : (e?.message || 'Could not initialize CDC slot.')))
      return
    }
    sink.current = new Map(pg.rows('products').map(r => [`products:${r.id}`, { ...r }]))
    S.current.sinkCount = sink.current.size
    bump()
    return pg.onChange(changes => {
      const tx = ++S.current.tx
      changes.forEach(c => ingestMock(c, tx))
      if (changes.length >= 3) tick('multi')
    })
  }, [])

  const animateLiveDots = async (items: any[], dup = false) => {
    const endStage = modeRef.current === 'native' ? 3 : (S.current.cons ? 6 : 4)
    const created: Ev[] = items.map(it => ({
      id: ++S.current.seq,
      op: it.op,
      table: it.table,
      before: it.before,
      after: it.after,
      tx: it.txId ?? 0,
      lsn: it.lsn ?? S.current.lsn,
      bytes: 96,
      t0: Date.now(),
      pos: 0,
      dup,
    }))
    evs.current.push(...created)
    bump()
    for (let step = 1; step <= endStage; step++) {
      await new Promise(r => setTimeout(r, 240))
      created.forEach(e => { e.pos = step })
      bump()
    }
    await new Promise(r => setTimeout(r, 220))
    evs.current = evs.current.filter(x => !created.includes(x))
    bump()
  }

  // Mock pipeline helpers
  const ingestMock = (c: Change, tx: number) => {
    const bytes = c.op === 'd' ? 64 : c.op === 'c' ? 128 : 96
    S.current.lsn = (typeof S.current.lsn === 'number' ? S.current.lsn : 0x16b3a28) + bytes
    const e: Ev = { id: ++S.current.seq, op: c.op, table: c.table, before: c.before, after: c.after, tx, lsn: S.current.lsn, bytes, t0: Date.now(), pos: 0 }
    const key = (c.after ?? c.before)?.id
    setTrig(t => [{ t: `tx ${tx} · ${c.op === 'c' ? 'INSERT' : c.op === 'u' ? 'UPDATE' : 'DELETE'} ${c.table} id=${key}` }, ...t].slice(0, 8))
    setWal(w => [`${fmtLsn(e.lsn)} · tx ${tx} · ${c.op} ${c.table} id=${key}`, ...w].slice(0, 8))
    evs.current.push(e)
    flowMock(e)
  }
  const moveMock = async (e: Ev, to: number) => { while (e.pos < to) { e.pos++; bump(); await new Promise(r => setTimeout(r, 420)) } }
  const flowMock = async (e: Ev) => {
    await moveMock(e, 2)
    if (!S.current.conn) { S.current.slotLag += e.bytes; e.parkedAt = Date.now(); bump(); return }
    if (modeRef.current === 'native') { await moveMock(e, 3); deliverMock(e); return }
    await toTopicMock(e)
  }
  const toTopicMock = async (e: Ev) => {
    await moveMock(e, 4)
    e.off = ++S.current.off; bump()
    if (!S.current.cons) { e.parkedAt = Date.now(); return }
    await toSinkMock(e)
  }
  const toSinkMock = async (e: Ev) => { await moveMock(e, 6); deliverMock(e) }
  const deliverMock = (e: Ev) => {
    e.done = true
    const key = `${e.table}:${(e.after ?? e.before).id}`
    const already = delivered.current.some(d => d.lsn === e.lsn)
    if (e.op === 'd') sink.current.delete(key)
    else sink.current.set(key, { ...e.after })
    S.current.sinkCount = sink.current.size
    S.current.lag = Math.round((modeRef.current === 'native' ? 6 : 45) + Math.random() * (modeRef.current === 'native' ? 8 : 60) + (e.parkedMs ?? 0))
    if (!already) delivered.current.push(e)
    setSinkLog(l => [(e.dup || already) ? `duplicate of LSN ${fmtLsn(e.lsn)} ignored: upsert by key ${key} is idempotent` : e.op === 'd' ? `delete ${key}, then a tombstone (key, null) so log compaction drops it` : `upsert ${key}`, ...l].slice(0, 8))
    setEnv({ before: e.before, after: e.after, source: { connector: 'postgresql', db: 'shop', schema: 'public', table: e.table, txId: e.tx, lsn: e.lsn }, op: e.op, ts_ms: e.t0, ...(modeRef.current === 'debezium' ? { kafka: { topic: `shop.public.${e.table}`, partition: 0, offset: e.off } } : {}) })
    tick('stream'); if (e.op === 'd') tick('delete'); if (e.dup || already) tick('dup')
    evs.current = evs.current.filter(x => x !== e)
    bump()
  }

  const toggleConn = async () => {
    const was = S.current.conn
    S.current.conn = !was; bump()
    if (IS_LIVE) {
      if (!was) {
        const hadLag = S.current.slotLag > 0
        setBusy(true)
        try {
          const t0 = performance.now()
          const res = await live.cdc.poll(modeRef.current, true, S.current.cons)
          S.current.lag = Math.round(performance.now() - t0)
          applyLiveState(res.state)
          if (hadLag && res.events?.length) tick('slot')
          if (res.events?.length) {
            tick('stream')
            if (res.events.some((x: any) => x.op === 'd')) tick('delete')
            await animateLiveDots(res.events)
          }
        } finally {
          setBusy(false)
        }
      }
      return
    }
    if (!was) {
      if (S.current.slotLag > 0) tick('slot')
      const parked = evs.current.filter(e => e.pos === 2)
      parked.forEach(e => { e.parkedMs = (e.parkedMs ?? 0) + Date.now() - (e.parkedAt ?? Date.now()) })
      S.current.slotLag = 0
      for (const e of parked) { if (modeRef.current === 'native') { await moveMock(e, 3); deliverMock(e) } else await toTopicMock(e) }
    }
  }

  const toggleCons = async () => {
    const was = S.current.cons
    S.current.cons = !was; bump()
    if (IS_LIVE) {
      if (!was) {
        const hadTopicLag = S.current.topicLag > 0
        setBusy(true)
        try {
          const res = await live.cdc.poll(modeRef.current, S.current.conn, true)
          applyLiveState(res.state)
          if (hadTopicLag) tick('topic')
        } finally {
          setBusy(false)
        }
      }
      return
    }
    if (!was) {
      const parked = evs.current.filter(e => e.pos === 4)
      parked.forEach(e => { e.parkedMs = (e.parkedMs ?? 0) + Date.now() - (e.parkedAt ?? Date.now()) })
      if (parked.length) tick('topic')
      for (const e of parked) await toSinkMock(e)
    }
  }

  const run = async (q: string) => {
    setErr('')
    if (IS_LIVE) {
      setBusy(true)
      try {
        const t0 = performance.now()
        const r1 = await live.cdc.run(q, false)
        if (!r1.ok) { setErr(r1.error || 'Query failed'); applyLiveState(r1.state); return }
        if ((r1.changedCount ?? 0) >= 3) tick('multi')
        const r2 = await live.cdc.poll(modeRef.current, S.current.conn, S.current.cons)
        S.current.lag = Math.round(performance.now() - t0)
        applyLiveState(r2.state)
        refresh('pg')
        if (r2.events?.length) {
          tick('stream')
          if (r2.events.some((x: any) => x.op === 'd')) tick('delete')
          await animateLiveDots(r2.events)
        }
      } catch (e: any) {
        setErr(e?.message || 'CDC query failed')
      } finally {
        setBusy(false)
      }
      return
    }
    const out = pg.execute(q)
    const e = out.find(x => x.type === 'error') as any
    if (e) setErr(e.message)
    refresh('pg')
  }

  const rollback = async () => {
    setErr('')
    if (IS_LIVE) {
      setBusy(true)
      try {
        const r = await live.cdc.run('', true)
        applyLiveState(r.state)
        tick('rollback')
      } catch (e: any) {
        setErr(e?.message || 'Rollback test failed')
      } finally {
        setBusy(false)
      }
      return
    }
    const tx = ++S.current.tx
    setTrig(t => [{ t: `tx ${tx} · UPDATE products id=12 price → 0`, rb: true }, ...t].slice(0, 8))
    setTimeout(() => { setTrig(t => t.map((x, i) => (i === 0 ? { ...x, t: x.t + '  (rolled back)' } : x))); tick('rollback') }, 900)
  }

  const restartConnector = async () => {
    setErr('')
    if (IS_LIVE) {
      setBusy(true)
      try {
        const r = await live.cdc.poll(modeRef.current, S.current.conn, S.current.cons, true)
        if (!r.events?.length) { setErr('Send a change first, then restart the connector.'); return }
        applyLiveState(r.state)
        tick('dup')
        await animateLiveDots(r.events, true)
      } finally {
        setBusy(false)
      }
      return
    }
    const recent = delivered.current.slice(-2)
    if (!recent.length) { setErr('Send a change first, then restart the connector.'); return }
    recent.forEach(d => { const e: Ev = { ...d, id: ++S.current.seq, pos: 2, dup: true, done: false, t0: Date.now() }; evs.current.push(e); modeRef.current === 'native' ? moveMock(e, 3).then(() => deliverMock(e)) : toTopicMock(e) })
  }

  const st = { ...S.current }
  const stages = STAGES[mode]
  const parkedTopic = IS_LIVE ? st.topicLag : evs.current.filter(e => e.pos === 4 && e.off && !S.current.cons).length

  return (
    <div className="stack">
      <Panel
        kicker="change data capture"
        title="Follow a committed change from PostgreSQL WAL to downstream consumers"
        right={
          <div className="row">
            {IS_LIVE ? <LiveBadge label="logical slot live" /> : <Sim>pipeline simulated</Sim>}
            <div className="seg">
              <button className={mode === 'native' ? 'on' : ''} onClick={() => setMode('native')}>Level 1 · native slot</button>
              <button className={mode === 'debezium' ? 'on' : ''} onClick={() => setMode('debezium')}>Level 2 · stream + Mongo sink</button>
            </div>
          </div>
        }
      >
        <p className="muted" style={{ margin: '0 0 12px', fontSize: 13.5 }}>
          {mode === 'native'
            ? 'Level 1 reads committed transactions directly from a PostgreSQL logical replication slot (test_decoding).'
            : IS_LIVE
              ? 'Level 2 streams decoded PostgreSQL WAL changes into a Redis Stream topic and applies idempotent upserts into a MongoDB read-model collection.'
              : 'Level 2: Debezium reads the slot and publishes each change to a Redpanda (Kafka) topic. A sink consumer keeps a MongoDB read model in sync.'}
        </p>
        <div className="row" style={{ marginBottom: 10 }}>
          <button disabled={busy} onClick={() => run('UPDATE products SET stock = stock - 1 WHERE id = 11')}><Icon n="edit" />UPDATE stock</button>
          <button disabled={busy} onClick={() => run("INSERT INTO orders (cust_id, prod_id, qty, created_at) VALUES (3, 11, 1, '2026-12-10')")}><Icon n="add" />INSERT order</button>
          <button
            disabled={busy}
            onClick={() => {
              const id = IS_LIVE ? st.maxOrderId : Math.max(...pg.rows('orders').map(r => r.id))
              run(`DELETE FROM orders WHERE id = ${id}`)
            }}
          >
            <Icon n="delete" />DELETE last order
          </button>
          <button disabled={busy} onClick={() => run('UPDATE products SET stock = stock + 1 WHERE id IN (11, 12, 13)')}><Icon n="stacks" />3-row transaction</button>
          <button disabled={busy} onClick={rollback}><Icon n="undo" />Rolled-back tx</button>
        </div>
        <div className="row">
          <button disabled={busy} onClick={toggleConn} style={!st.conn ? { borderColor: 'var(--gold)', color: 'var(--gold)' } : undefined}>
            <Icon n={st.conn ? 'pause' : 'play_arrow'} />{st.conn ? (mode === 'native' ? 'Pause consumer' : 'Pause connector') : 'Resume'}
          </button>
          {mode === 'debezium' && (
            <button disabled={busy} onClick={toggleCons} style={!st.cons ? { borderColor: 'var(--gold)', color: 'var(--gold)' } : undefined}>
              <Icon n={st.cons ? 'stop' : 'play_arrow'} />{st.cons ? 'Stop sink consumer' : 'Start sink consumer'}
            </button>
          )}
          <button disabled={busy} onClick={restartConnector}><Icon n="replay" />Replay last events (at-least-once)</button>
          <span className="grow" />
          <input type="text" value={sql} onChange={e => setSql(e.target.value)} style={{ minWidth: 260, flex: 1, fontFamily: 'var(--mono)', fontSize: 12.5 }} aria-label="SQL to run" onKeyDown={e => e.key === 'Enter' && run(sql)} />
          <button className="primary" disabled={busy} onClick={() => run(sql)}><Icon n="play_arrow" />Run SQL</button>
        </div>
        {err && <div className="errbox" style={{ marginTop: 10 }}><Icon n="error" /><span>{err}</span></div>}
      </Panel>

      <Panel kicker="pipeline" title={mode === 'native' ? 'PostgreSQL → replication slot → consumer' : `PostgreSQL → slot → ${IS_LIVE ? 'Redis Stream' : 'Redpanda'} → MongoDB`}>
        <div className="metrics" style={{ marginBottom: 18 }}>
          <Metric keyM label="Slot lag (WAL retained)" value={`${st.slotLag} B`} icon="database" />
          {mode === 'debezium' && <Metric label="Stream lag" value={`${parkedTopic} msgs`} icon="stacks" />}
          <Metric label={IS_LIVE ? 'End-to-end latency' : 'End-to-end lag (simulated)'} value={st.lag == null ? '—' : `${st.lag} ms`} icon="timer" />
          <Metric label={mode === 'debezium' ? 'MongoDB read-model docs' : 'Rows tracked'} value={st.sinkCount} icon="inventory_2" />
        </div>
        <svg viewBox={`0 0 680 ${mode === 'native' ? 140 : 230}`} width="100%" style={{ maxWidth: 880, display: 'block', margin: '0 auto' }} role="img" aria-label="CDC pipeline">
          {stages.slice(0, -1).map((_, i) => { const [x1, y1] = XY(mode, i), [x2, y2] = XY(mode, i + 1); return <line key={i} x1={x1} y1={y1} x2={x2} y2={y2} stroke="var(--line2)" strokeDasharray="5 5" strokeWidth={1.4} /> })}
          {stages.map((s, i) => {
            const [x, y] = XY(mode, i)
            const bad = (i === 3 && !st.conn) || (i === 5 && !st.cons)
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
            return <motion.circle key={e.id} r={8} fill={c} stroke="var(--bg0)" strokeWidth={2} initial={false} animate={{ cx: x + ((k % 4) - 1.5) * 7, cy: y - 34 }} transition={{ duration: .25, ease: 'easeInOut' }} />
          })}
        </svg>
        <div className="legend" style={{ marginTop: 8 }}>
          <span><i style={{ background: 'var(--lilac)', borderRadius: '50%' }} />update</span>
          <span><i style={{ background: 'var(--mint)', borderRadius: '50%' }} />insert</span>
          <span><i style={{ background: 'var(--coral)', borderRadius: '50%' }} />delete</span>
          <span><i style={{ background: 'var(--gold)', borderRadius: '50%' }} />redelivered</span>
        </div>
      </Panel>

      <Tabs
        value={tab}
        onChange={setTab}
        items={[
          { id: 'feeds', label: 'Trigger vs WAL feed', icon: 'compare_arrows', badge: wal.length || undefined },
          { id: 'envelope', label: 'Change event JSON', icon: 'data_object' },
          { id: 'exercises', label: 'Sink & checklist', icon: 'task_alt', badge: `${done.size}/${EXERCISES.filter(([k]) => mode === 'debezium' || k !== 'topic').length}` },
        ]}
      />

      {tab === 'feeds' && (
        <div className="lab2">
          <Panel kicker="trigger-based" title="AFTER ROW trigger feed">
            <ul className="feed">
              {trig.length
                ? trig.map((t, i) => <li key={i} className={t.rb ? 'rb' : 'ok'}>{t.t}</li>)
                : <li className="faint">Fires inside the transaction — even one that later rolls back.</li>}
            </ul>
          </Panel>
          <Panel kicker="log-based" title="Logical decoding (committed WAL only)">
            <ul className="feed">
              {wal.length
                ? wal.map((t, i) => <li key={i} className="ok">{t}</li>)
                : <li className="faint">Only committed transactions appear, in exact commit LSN order.</li>}
            </ul>
          </Panel>
        </div>
      )}

      {tab === 'envelope' && (
        <Panel kicker="envelope" title={mode === 'debezium' ? 'Last streamed CDC envelope' : 'Last decoded WAL change'}>
          {env
            ? <pre className="plan" style={{ maxHeight: 340, overflow: 'auto' }}>{JSON.stringify(env, (k, v) => (k === 'lsn' ? fmtLsn(v) : v), 2)}</pre>
            : <div className="empty">Run an INSERT, UPDATE, or DELETE above to inspect its decoded before/after JSON payload.</div>}
        </Panel>
      )}

      {tab === 'exercises' && (
        <div className="lab2">
          <Panel kicker="sink" title={mode === 'debezium' ? 'MongoDB read-model writes' : 'Consumer log'}>
            <ul className="feed">
              {sinkLog.length
                ? sinkLog.map((t, i) => <li key={i} className={t.startsWith('duplicate') ? '' : 'ok'} style={t.startsWith('duplicate') ? { borderColor: 'var(--gold)', color: 'var(--gold)' } : undefined}>{t}</li>)
                : <li className="faint">Nothing delivered yet.</li>}
            </ul>
          </Panel>
          <Panel kicker="exercises" title="Try each CDC scenario">
            <div className="stack" style={{ gap: 8 }}>
              {EXERCISES.filter(([k]) => mode === 'debezium' || k !== 'topic').map(([k, t]) => (
                <div key={k} className="row" style={{ gap: 10, fontSize: 13.5 }}>
                  <Icon n={done.has(k) ? 'check_circle' : 'radio_button_unchecked'} style={{ color: done.has(k) ? 'var(--mint)' : 'var(--faint)' }} />
                  <span className={done.has(k) ? '' : 'muted'}>{t}</span>
                </div>
              ))}
            </div>
          </Panel>
        </div>
      )}
    </div>
  )
}
