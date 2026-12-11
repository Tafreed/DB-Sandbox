import { useState } from 'react'
import { IS_LIVE, LANG, api } from '../data/api'
import { info } from '../data/engines'
import type { EngineId, ExecEvent } from '../types'
import { QueryEditor } from '../editor/QueryEditor'
import { Icon, LiveBadge, Panel, Sim, Tabs, cx, cssVars } from '../ui'
import css from './Compare.module.scss'

interface Task { name: string; why: string; q: Partial<Record<EngineId, string>>; notes: Partial<Record<EngineId, string>> }
const TASKS: Task[] = [
  {
    name: "Ben's purchases", why: 'One customer and what they bought: a join in SQL, an embedded field in MongoDB, one hop in Neo4j, a precomputed list in Redis.',
    q: {
      pg: "SELECT p.name\nFROM orders o\nJOIN customers c ON c.id = o.cust_id\nJOIN products p ON p.id = o.prod_id\nWHERE c.name = 'Ben';",
      mongo: 'db.orders.find({ "customer.name": "Ben" })',
      neo: 'MATCH (c:Person {name: "Ben"})-[:BOUGHT]->(p:Product)\nRETURN p.name',
      redis: 'LRANGE cart:ben 0 -1',
    },
    notes: { pg: 'Joins three tables at query time.', mongo: 'No join: the customer is copied into each order. No index on customer.name, so it scans.', neo: 'Finds Ben, then follows BOUGHT pointers.', redis: 'Fastest, but only because you stored this exact answer ahead of time.' },
  },
  {
    name: 'Everyone in Austin', why: 'Filtering by a value. Engines differ a lot when there is no index for the filter.',
    q: {
      pg: "SELECT name FROM customers WHERE city = 'Austin';",
      mongo: 'db.orders.find({ "customer.city": "Austin" })',
      neo: 'MATCH (p:Person)\nWHERE p.city = "Austin"\nRETURN p.name',
      redis: 'SCAN 0 MATCH session:*',
    },
    notes: { pg: 'Seq Scan: no index on city.', mongo: 'IXSCAN on customer.city_1.', neo: 'Label scan over every :Person, then a filter.', redis: 'Redis cannot search by value. You would keep a set like city:austin yourself.' },
  },
]
const IDS: EngineId[] = ['pg', 'mongo', 'neo', 'redis']

export function Compare() {
  const [ti, setTi] = useState(0)
  const [pick, setPick] = useState<EngineId | 'all'>('pg')
  const [res, setRes] = useState<Partial<Record<EngineId, { ms: number; examined: number; rows: number; err?: string }>>>({})
  const [busy, setBusy] = useState(false)
  const t = TASKS[ti]

  const runAll = async () => {
    setBusy(true); setRes({})
    try {
      for (const id of IDS) {
        if (!IS_LIVE) await new Promise(r => setTimeout(r, 350))
        const evs: ExecEvent[] = await api.execute(id, t.q[id]!)
        const ms = evs.reduce((a, e) => a + (e.type === 'step' ? e.ms : 0), 0)
        const d = evs.find(e => e.type === 'done') as any
        const err = (evs.find(e => e.type === 'error') as any)?.message
        setRes(r => ({ ...r, [id]: { ms, examined: d?.rowsExamined ?? 0, rows: d?.rowsOut ?? 0, err } }))
      }
    } finally {
      setBusy(false)
    }
  }
  const max = Math.max(0.001, ...Object.values(res).map(r => r!.ms))
  const shownEngines = pick === 'all' ? IDS : [pick]

  return (
    <div className="stack">
      <Panel
        kicker="compare"
        title="Same question, four databases"
        right={
          <div className="row">
            {IS_LIVE ? <LiveBadge label="4 live engines" /> : <Sim>timings simulated</Sim>}
            <button className="primary" onClick={runAll} disabled={busy}><Icon n="play_arrow" />Run on all four</button>
          </div>
        }
      >
        <div className={cx('row', css.tasks)}>
          {TASKS.map((x, i) => <button key={x.name} className={cx('chip', i === ti && 'on')} onClick={() => { setTi(i); setRes({}) }} disabled={busy}>{x.name}</button>)}
        </div>
        <p className={cx('muted', css.why)}>{t.why}</p>
        <div className={css.bars}>
          {IDS.map(id => {
            const r = res[id]
            return (
              <div
                className={cx('hbar', css.bar)}
                key={id}
                onClick={() => setPick(id)}
              >
                <span className={cx('row', css.engine)}><span className="dot" style={cssVars({ '--c': info(id).color })} /><b>{info(id).engine}</b></span>
                <div className="trk"><i style={cssVars({ '--w': r ? `${Math.max(1.5, (r.ms / max) * 100)}%` : '0', '--c': info(id).color })} /></div>
                <span className="num">{r ? (r.err ? 'error' : `${r.ms.toFixed(3)} ms · ${r.examined} examined · ${r.rows} out`) : busy ? '…' : 'click Run'}</span>
              </div>
            )
          })}
        </div>
      </Panel>

      <Tabs
        value={pick}
        onChange={setPick}
        items={[
          ...IDS.map(id => ({ id, label: info(id).engine })),
          { id: 'all' as const, label: 'Compare side by side', icon: 'grid_view' },
        ]}
      />

      <div className={shownEngines.length > 1 ? 'lab2' : 'stack'}>
        {shownEngines.map(id => (
          <Panel key={id + ti} kicker={info(id).type} title={`${info(id).engine} query`} pad={false}>
            <QueryEditor path={`cmp-${id}-${ti}`} lang={LANG[id] ?? 'sql'} value={t.q[id]!} onChange={() => {}} readOnly height={shownEngines.length === 1 ? 150 : 120} />
            <div className="edbar"><Icon n="info" tone="lilac" /><span className={cx('muted', css.note)}>{t.notes[id]}</span></div>
          </Panel>
        ))}
      </div>
    </div>
  )
}
