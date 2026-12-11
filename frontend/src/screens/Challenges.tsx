import { useCallback, useState } from 'react'
import { IS_LIVE, LANG, api } from '../data/api'
import { info } from '../data/engines'
import { QueryEditor } from '../editor/QueryEditor'
import type { EngineId, ExecEvent } from '../types'
import { Icon, Panel, ResultTable, cx, cssVars } from '../ui'
import css from './Challenges.module.scss'

interface Challenge { id: string; engine: EngineId; title: string; task: string; start: string; ref: string; ordered?: boolean; hints: string[]; level: string }

export const CHALLENGES: Challenge[] = [
  { id: 'oos', engine: 'pg', level: 'Basics', title: 'Out of stock', task: 'List the names of products with no stock left.', start: 'SELECT name\nFROM products\nWHERE ', ref: 'SELECT name FROM products WHERE stock = 0', hints: ['Filter rows with WHERE.', 'Which column holds the stock count?', 'WHERE stock = 0'] },
  { id: 'city', engine: 'pg', level: 'Joins', title: 'Orders per city', task: 'For each customer city, count how many orders were placed.', start: 'SELECT c.city, COUNT(*) AS orders\nFROM orders o\n', ref: 'SELECT c.city, COUNT(*) AS orders FROM orders o JOIN customers c ON c.id = o.cust_id GROUP BY c.city', hints: ['Orders only know cust_id. You need the customers table for the city.', 'JOIN customers c ON c.id = o.cust_id', 'Finish with GROUP BY c.city'] },
  { id: 'never', engine: 'pg', level: 'Joins', title: 'Customers who never ordered', task: 'Find the names of customers who have no orders at all.', start: 'SELECT c.name\nFROM customers c\nJOIN orders o ON o.cust_id = c.id;', ref: 'SELECT c.name FROM customers c LEFT JOIN orders o ON o.cust_id = c.id WHERE o.id IS NULL', hints: ['An inner JOIN keeps only customers that have a matching order: the opposite of what you want.', 'A LEFT JOIN keeps every customer and fills the order side with NULL when there is no match.', 'LEFT JOIN orders o ON o.cust_id = c.id WHERE o.id IS NULL'] },
  { id: 'top3', engine: 'pg', level: 'Aggregates', title: 'Top 3 products by revenue', task: 'Show product name and revenue (price × qty summed over orders), highest first, top 3 only.', start: 'SELECT p.name, SUM(p.price * o.qty) AS revenue\nFROM orders o\nJOIN products p ON p.id = o.prod_id\n', ref: 'SELECT p.name, SUM(p.price * o.qty) AS revenue FROM orders o JOIN products p ON p.id = o.prod_id GROUP BY p.name ORDER BY revenue DESC LIMIT 3', ordered: true, hints: ['Aggregate per product with GROUP BY.', 'Sort with ORDER BY revenue DESC.', 'Keep three rows with LIMIT 3.'] },
  { id: 'pending', engine: 'mongo', level: 'Documents', title: 'Big pending orders', task: 'Find pending orders with a total above 40.', start: 'db.orders.find({ status: "pending" })', ref: 'db.orders.find({ status: "pending", total: { $gt: 40 } })', hints: ['Add a second condition to the same filter object.', 'Comparison operators look like { $gt: 40 }.', '{ status: "pending", total: { $gt: 40 } }'] },
  { id: 'fof', engine: 'neo', level: 'Graphs', title: 'Friends of friends', task: 'Return the names of people two FRIEND hops away from Ana (not Ana herself).', start: 'MATCH (a:Person {name: "Ana"})-[:FRIEND]-(f)\nRETURN f.name', ref: 'MATCH (a:Person {name: "Ana"})-[:FRIEND]-(f)-[:FRIEND]-(fof) WHERE fof.name <> "Ana" RETURN DISTINCT fof.name', hints: ['Extend the pattern with another -[:FRIEND]-(fof) hop.', 'Ana is a friend of her friends, so filter her out with WHERE.', 'Use RETURN DISTINCT in case two paths reach the same person.'] },
  { id: 'freezer', engine: 'ts', level: 'Time-series', title: 'Freezer by the day', task: 'Show the average freezer temperature per day (1-day time buckets), oldest day first, rounded to 1 decimal.', start: "SELECT time_bucket('1 day', ts) AS day, \nFROM readings\nWHERE sensor = 'freezer'\n", ref: "SELECT time_bucket('1 day', ts) AS day, round(avg(temp_c)::numeric, 1) AS avg_c FROM readings WHERE sensor = 'freezer' GROUP BY day ORDER BY day", ordered: true, hints: ["Add the average to the SELECT list: round(avg(temp_c)::numeric, 1).", 'Group by the bucket: GROUP BY day.', 'Finish with ORDER BY day so the oldest day comes first.'] },
  { id: 'sound', engine: 'vec', level: 'Vectors', title: 'Closest to a sound', task: 'Return the names of the 3 items nearest to the vector [0.15,0.15,0.85] (Euclidean distance), nearest first.', start: 'SELECT name\nFROM items\n', ref: "SELECT name FROM items ORDER BY embedding <-> '[0.15,0.15,0.85]' LIMIT 3", ordered: true, hints: ['Similarity search is just ORDER BY a distance.', "<-> is Euclidean distance: ORDER BY embedding <-> '[0.15,0.15,0.85]'", 'Keep the three nearest with LIMIT 3.'] },
  { id: 'lb', engine: 'redis', level: 'Key-value', title: 'Leaderboard top 2', task: 'Return the two biggest buyers with their scores from the top:buyers sorted set, highest first.', start: 'ZRANGE top:buyers 0 1', ref: 'ZREVRANGE top:buyers 0 1 WITHSCORES', ordered: true, hints: ['ZRANGE sorts from low to high.', 'There is a command that reads a sorted set from high to low.', 'Add WITHSCORES to include the scores.'] },
]

const READONLY: Record<string, RegExp> = { pg: /^\s*(SELECT|WITH)\b/i, mongo: /\.(find|findOne|countDocuments)\(/, neo: /\bRETURN\b/i, redis: /^\s*(Z(REV)?RANGE|GET|HGETALL|LRANGE|HGET|KEYS|TTL)\b/i }
const resultOf = (evs: ExecEvent[]) => evs.find(e => e.type === 'result') as Extract<ExecEvent, { type: 'result' }> | undefined
const errOf = (evs: ExecEvent[]) => (evs.find(e => e.type === 'error') as any)?.message as string | undefined
const norm = (engine: EngineId, r: any[][]) => (engine === 'redis' ? r.map(x => [x[1]]) : r).map(x => JSON.stringify(x.map(v => (typeof v === 'number' ? +v.toFixed(2) : v))))

export function Challenges() {
  const [ci, setCi] = useState(0)
  const c = CHALLENGES[ci]
  const [code, setCode] = useState<Record<string, string>>({})
  const [res, setRes] = useState<{ ok: boolean; msg: string; rows?: any[][]; cols?: string[] } | null>(null)
  const [hint, setHint] = useState(0)
  const [solved, setSolved] = useState<Set<string>>(new Set(['oos']))
  const [busy, setBusy] = useState(false)
  const q = code[c.id] ?? c.start
  const lang = LANG[c.engine] ?? 'sql'
  const validate = useCallback((t: string, signal?: AbortSignal) => api.validate(c.engine, t, signal), [c.engine])

  const pick = (i: number) => { setCi(i); setRes(null); setHint(0) }
  const check = async () => {
    if (busy) return
    if (!READONLY[c.engine].test(q)) { setRes({ ok: false, msg: 'Challenges check read-only queries. Write a query that reads data.' }); return }
    setBusy(true)
    try {
      const [mine, ref] = await Promise.all([api.execute(c.engine, q), api.execute(c.engine, c.ref)])
      const e = errOf(mine)
      if (e) { setRes({ ok: false, msg: e }); return }
      const refErr = errOf(ref)
      if (refErr) { setRes({ ok: false, msg: refErr }); return }
      const a = resultOf(mine), b = resultOf(ref)
      if (!a || !b) { setRes({ ok: false, msg: 'Query did not return a result set.' }); return }
      const A = norm(c.engine, a.rows), B = norm(c.engine, b.rows)
      const same = c.ordered ? JSON.stringify(A) === JSON.stringify(B) : JSON.stringify([...A].sort()) === JSON.stringify([...B].sort())
      if (same) { setSolved(s => new Set(s).add(c.id)); setRes({ ok: true, msg: `Correct: ${b.rows.length} row${b.rows.length === 1 ? '' : 's'}, matching the expected result${c.ordered ? ' in the right order' : ''}.`, rows: a.rows, cols: a.columns }) }
      else setRes({ ok: false, msg: `Not yet. Expected ${b.rows.length} row${b.rows.length === 1 ? '' : 's'}, got ${a.rows.length}.${A.length === B.length && c.ordered ? ' The order is different.' : ''}`, rows: a.rows, cols: a.columns })
    } finally {
      setBusy(false)
    }
  }
  const byLevel = CHALLENGES.reduce((m, x, i) => { (m[x.level] ??= []).push([x, i]); return m }, {} as Record<string, [Challenge, number][]>)

  return (
    <div className={css.layout}>
      <Panel kicker="packs" title={`${solved.size} of ${CHALLENGES.length} solved`}>
        <div className={css.list}>
          {Object.entries(byLevel).map(([lv, list]) => (
            <div key={lv}>
              <div className={css.level}>{lv}</div>
              {list.map(([x, i]) => (
                <button key={x.id} className={i === ci ? 'on' : ''} onClick={() => pick(i)}>
                  <Icon n={solved.has(x.id) ? 'check_circle' : 'radio_button_unchecked'} tone={solved.has(x.id) ? 'mint' : 'faint'} />
                  <span className={css.title}>{x.title}</span>
                  <span className="dot" style={cssVars({ '--c': info(x.engine).color })} title={info(x.engine).engine} />
                </button>
              ))}
            </div>
          ))}
        </div>
      </Panel>
      <div className="stack">
        <Panel kicker={`${info(c.engine).engine} · ${c.level}`} title={c.title} pad={false}
          right={IS_LIVE ? <span className="tpill mono t-mint">{info(c.engine).engine} live</span> : undefined}>
          <div className="pb"><p className={css.task}>{c.task}</p></div>
          <div className="editor-wrap">
            <QueryEditor key={c.id} path={`ch-${c.id}`} lang={lang} value={q} onChange={v => setCode(s => ({ ...s, [c.id]: v }))} onRun={() => check()} validate={validate} height={150} />
          </div>
          <div className="edbar">
            <button className="primary" disabled={busy} onClick={check}><Icon n="task_alt" />{busy ? 'Working…' : 'Check'}</button>
            <button onClick={() => setHint(h => Math.min(c.hints.length, h + 1))} disabled={hint >= c.hints.length}><Icon n="lightbulb" />Hint {hint ? `(${hint}/${c.hints.length})` : ''}</button>
            <span className="grow" />
            <button className="ghost" onClick={() => { setCode(s => ({ ...s, [c.id]: c.ref })); setRes(null) }}>Show solution</button>
          </div>
        </Panel>
        {hint > 0 && <Panel kicker="hints">{c.hints.slice(0, hint).map((h, i) => <div key={i} className={cx('row', css.hint)}><Icon n="lightbulb" tone="gold" />{h}</div>)}</Panel>}
        {res && (
          <Panel kicker="check" title={res.ok ? 'Passed' : 'Try again'} right={<Icon n={res.ok ? 'check_circle' : 'cancel'} size={22} tone={res.ok ? 'mint' : 'coral'} />}>
            <p className={css.msg}>{res.msg}</p>
            {res.rows && res.cols && <ResultTable columns={res.cols} rows={res.rows} />}
          </Panel>
        )}
      </div>
    </div>
  )
}
