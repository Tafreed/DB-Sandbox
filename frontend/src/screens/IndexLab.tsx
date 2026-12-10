import { useEffect, useState } from 'react'
import { IS_LIVE } from '../data/api'
import { API_URL, OfflineError, live } from '../data/live'
import { Icon, LiveBadge, Metric, Panel, Sim, Tabs } from '../ui'
import { jitter } from '../data/mock/timing'

const QUERIES = [
  { id: 'cust', col: 'cust_id', sql: 'SELECT * FROM orders WHERE cust_id = 4821;', sel: (n: number) => Math.min(n, 12), cond: 'cust_id = 4821', why: 'Very selective: about 12 rows out of the whole table.' },
  { id: 'date', col: 'created_at', sql: "SELECT * FROM orders WHERE created_at > now() - interval '1 day';", sel: (n: number) => Math.round(n / 365), cond: "created_at > (now() - '1 day'::interval)", why: 'A range: one day out of a year of orders, about 0.3%.' },
  { id: 'status', col: 'status', sql: "SELECT * FROM orders WHERE status = 'shipped';", sel: (n: number) => Math.round(n * 0.62), cond: "status = 'shipped'", why: 'Not selective: 62% of orders are shipped. Watch what the planner does.' },
]
const SCALES = [1_000, 10_000, 100_000, 1_000_000]

interface Run { label: string; ms: number; plan: string; examined: number }

export function IndexLab() {
  const [n, setN] = useState(IS_LIVE ? 100_000 : 1_000_000)
  const [qi, setQi] = useState(0)
  const [tab, setTab] = useState<'experiment' | 'benchmarks'>('experiment')
  const [idx, setIdx] = useState<Set<string>>(new Set())
  const [runs, setRuns] = useState<Run[]>([])
  const [prog, setProg] = useState(0)
  const [busy, setBusy] = useState(false)
  const [plan, setPlan] = useState('')
  const [note, setNote] = useState('')
  const [liveInsertCost, setLiveInsertCost] = useState<number | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const q = QUERIES[qi]
  const hasIdx = idx.has(q.col)

  const syncScale = async (targetRows: number) => {
    if (!IS_LIVE) return
    setBusy(true)
    setErr(null)
    setProg(0.35)
    setNote(`Ensuring ${targetRows.toLocaleString()} real rows in PostgreSQL (generate_series)…`)
    try {
      const res = await live.indexLab.setup(targetRows)
      setIdx(new Set(res.indexes))
      setLiveInsertCost(res.insertCostMs)
      setProg(1)
      setNote(
        res.buildMs > 0
          ? `Generated ${res.rows.toLocaleString()} rows with generate_series(1, ${res.rows}) and ran ANALYZE in ${res.buildMs.toFixed(1)} ms.`
          : `Ready: ${res.rows.toLocaleString()} real rows in lab_index.orders.`
      )
    } catch (e: any) {
      setProg(0)
      setErr(e instanceof OfflineError ? `${e.message} Start the backend at ${API_URL}.` : (e?.message || 'Could not reach PostgreSQL.'))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    if (IS_LIVE) syncScale(n)
  }, [])

  const onScaleChange = async (nextN: number) => {
    setN(nextN)
    setPlan('')
    if (IS_LIVE) await syncScale(nextN)
  }

  const animate = (dur: number, total: number, label: string) => new Promise<void>(res => {
    const t0 = performance.now()
    const f = () => { const p = Math.min(1, (performance.now() - t0) / dur); setProg(p); setNote(`${label} ${Math.round(total * p).toLocaleString()} of ${total.toLocaleString()}`); p < 1 ? requestAnimationFrame(f) : res() }
    f()
  })

  const run = async () => {
    setBusy(true)
    setErr(null)
    if (IS_LIVE) {
      setPlan('')
      setProg(0.5)
      setNote('Running EXPLAIN (ANALYZE, BUFFERS) on PostgreSQL…')
      try {
        const res = await live.indexLab.explain(q.id)
        setIdx(new Set(res.indexes))
        const nowHasIdx = res.indexes.includes(q.col)
        setProg(1)
        setPlan(res.plan)
        const skipped = nowHasIdx && res.scanKind === 'seq'
        setNote(
          skipped
            ? `orders_${q.col}_idx exists, but PostgreSQL's planner skipped it: reading ${res.rowsOut.toLocaleString()} of ${n.toLocaleString()} rows (${Math.round((res.rowsOut / n) * 100)}%) sequentially is cheaper than random index I/O.`
            : res.scanKind !== 'seq'
              ? `PostgreSQL used ${res.scanKind === 'bitmap' ? 'Bitmap Index + Heap Scan' : 'Index Scan'} and returned ${res.rowsOut.toLocaleString()} rows in ${res.ms.toFixed(3)} ms.`
              : `No index on ${q.col}, so PostgreSQL scanned all ${res.examined.toLocaleString()} rows.`
        )
        const tag = `${q.col} · ${res.scanKind} · ${n >= 1e6 ? n / 1e6 + 'M' : n / 1e3 + 'K'}`
        setRuns(r => [...r, { label: tag, ms: res.ms, plan: res.plan, examined: res.examined }].slice(-8))
      } catch (e: any) {
        setProg(0)
        setErr(e?.message || 'EXPLAIN ANALYZE failed')
      } finally {
        setBusy(false)
      }
      return
    }

    const m = q.sel(n)
    const frac = m / n
    const useIdx = hasIdx && frac < 0.08
    const bitmap = useIdx && frac > 0.002
    let ms: number, examined: number, text: string
    if (useIdx) {
      examined = m
      ms = jitter(0.02 + Math.log2(n) * 0.002 + m * (bitmap ? 0.0009 : 0.0012))
      text = bitmap
        ? `Bitmap Heap Scan on orders  (actual rows=${m.toLocaleString()})\n  Recheck Cond: (${q.cond})\n  ->  Bitmap Index Scan on orders_${q.col}_idx\n        Index Cond: (${q.cond})`
        : `Index Scan using orders_${q.col}_idx on orders  (actual rows=${m.toLocaleString()})\n  Index Cond: (${q.cond})`
    } else {
      examined = n
      ms = jitter(0.02 + n * (n >= 100_000 ? 0.000075 : 0.00018))
      text = `${n >= 100_000 ? 'Gather  (workers=2)\n  ->  Parallel ' : ''}Seq Scan on orders  (actual rows=${m.toLocaleString()})\n${n >= 100_000 ? '      ' : '  '}Filter: (${q.cond})\n${n >= 100_000 ? '      ' : '  '}Rows Removed by Filter: ${(n - m).toLocaleString()}`
    }
    text += `\nExecution Time: ${ms.toFixed(3)} ms`
    setPlan('')
    await animate(useIdx ? 350 : Math.min(2200, 300 + n / 600), examined, useIdx ? 'Index entries followed:' : 'Rows checked:')
    setPlan(text)
    setNote(hasIdx && !useIdx ? `An index on ${q.col} exists, but the planner skipped it: reading ${Math.round(frac * 100)}% of the table through an index costs more random I/O than one sequential pass.` : useIdx ? `The index jumped straight to the ${m.toLocaleString()} matching rows.` : `No index on ${q.col}, so PostgreSQL checked every row.`)
    setRuns(r => [...r, { label: `${q.col} · ${useIdx ? (bitmap ? 'bitmap' : 'index') : 'seq'} · ${n >= 1e6 ? n / 1e6 + 'M' : n / 1e3 + 'K'}`, ms, plan: text, examined }].slice(-8))
    setBusy(false)
  }

  const toggleIdx = async () => {
    setBusy(true)
    setErr(null)
    if (IS_LIVE) {
      const action = hasIdx ? 'drop' : 'create'
      setProg(0.45)
      setNote(action === 'create' ? `Building real B-tree orders_${q.col}_idx on ${n.toLocaleString()} rows…` : `Dropping orders_${q.col}_idx…`)
      try {
        const res = await live.indexLab.toggleIndex(q.col, action)
        setIdx(new Set(res.indexes))
        setLiveInsertCost(res.insertCostMs)
        setProg(1)
        setNote(
          action === 'create'
            ? `CREATE INDEX orders_${q.col}_idx ON orders (${q.col});  built in ${res.actionMs.toFixed(1)} ms`
            : `DROP INDEX orders_${q.col}_idx;  (${res.actionMs.toFixed(1)} ms)`
        )
      } catch (e: any) {
        setProg(0)
        setErr(e?.message || 'Index DDL failed')
      } finally {
        setBusy(false)
      }
      return
    }

    const s = new Set(idx)
    if (hasIdx) { s.delete(q.col); setNote(`DROP INDEX orders_${q.col}_idx;`) }
    else {
      await animate(Math.min(1800, 200 + n / 800), n, 'Building B-tree, keys sorted:')
      s.add(q.col)
      setNote(`CREATE INDEX orders_${q.col}_idx ON orders (${q.col});  built in ${jitter(0.3 + n * 0.0006).toFixed(1)} ms`)
    }
    setIdx(s); setBusy(false)
  }

  const max = Math.max(...runs.map(r => r.ms), 0.001)
  const writeCost = IS_LIVE && liveInsertCost != null ? liveInsertCost : 0.03 + 0.012 * (idx.size + 1)
  return (
    <div className="stack">
      <Tabs
        value={tab}
        onChange={setTab}
        items={[
          { id: 'experiment', label: 'Run experiment', icon: 'bolt' },
          { id: 'benchmarks', label: 'Run history & write cost', icon: 'bar_chart', badge: runs.length || undefined },
        ]}
        right={IS_LIVE ? <LiveBadge /> : <Sim>timings simulated</Sim>}
      />

      {tab === 'experiment' ? (
        <Panel kicker="experiment" title="Make a slow query fast">
          <div className="row" style={{ marginBottom: 14 }}>
            {QUERIES.map((x, i) => <button key={x.id} className={'chip' + (i === qi ? ' on' : '')} disabled={busy} onClick={() => { setQi(i); setPlan('') }}>{x.col}</button>)}
            <span className="grow" />
            <label className="row muted" style={{ fontSize: 13.5 }}>Rows in orders
              <select value={n} disabled={busy} onChange={e => onScaleChange(+e.target.value)}>{SCALES.map(s => <option key={s} value={s}>{s.toLocaleString()}</option>)}</select>
            </label>
          </div>
          <pre className="plan" style={{ marginBottom: 12 }}>{q.sql}</pre>
          <p className="muted" style={{ margin: '0 0 14px', fontSize: 13.5 }}>{q.why}</p>
          <div className="row" style={{ marginBottom: 14 }}>
            <button className="primary" onClick={run} disabled={busy}><Icon n="play_arrow" />Run with EXPLAIN ANALYZE</button>
            <button onClick={toggleIdx} disabled={busy}><Icon n={hasIdx ? 'delete' : 'add'} />{hasIdx ? `Drop index on ${q.col}` : `Create index on ${q.col}`}</button>
            <span className="faint mono" style={{ fontSize: 12 }}>indexes: orders_pkey{[...idx].map(c => `, orders_${c}_idx`).join('')}</span>
          </div>
          <div className="prog"><i style={{ width: `${prog * 100}%` }} /></div>
          <div className="faint mono" style={{ fontSize: 12.5, marginTop: 8, minHeight: 18 }}>{note}</div>
          {err && <div className="errbox" style={{ marginTop: 12 }}><Icon n="error" /><span>{err}</span></div>}
          {plan && <pre className="plan" style={{ marginTop: 14 }}>{plan}</pre>}
        </Panel>
      ) : (
        <div className="lab2">
          <Panel kicker="history" title="Measured run times">
            {runs.length === 0 && <div className="empty">Run a query on the experiment tab, create an index, and run it again to compare.</div>}
            {runs.map((r, i) => (
              <div className="hbar" key={i}>
                <span className="mono" style={{ fontSize: 12 }}>{r.label}</span>
                <div className="trk"><i style={{ width: `${Math.max(1, (r.ms / max) * 100)}%`, background: r.label.includes('seq') ? 'var(--coral)' : 'var(--mint)' }} /></div>
                <span className="mono" style={{ fontSize: 12, textAlign: 'right' }}>{r.ms < 1 ? r.ms.toFixed(3) : r.ms.toFixed(1)} ms</span>
              </div>
            ))}
          </Panel>
          <Panel kicker="trade-off" title="Indexes are not free">
            <div className="metrics" style={{ marginBottom: 14 }}>
              <Metric label="Insert cost per row" value={`${writeCost.toFixed(3)} ms`} icon="add_circle" />
              <Metric label="Index count on orders" value={idx.size + 1} icon="account_tree" />
            </div>
            <p className="muted" style={{ fontSize: 13.5, marginBottom: 0 }}>Every INSERT and UPDATE must also update each index. Add the ones your queries need, and check EXPLAIN ANALYZE to make sure the planner actually uses them.</p>
          </Panel>
        </div>
      )}
    </div>
  )
}
