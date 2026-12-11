import { useCallback, useState } from 'react'
import { IS_LIVE, LANG, api } from '../data/api'
import { info } from '../data/engines'
import { live } from '../data/live'
import { QueryEditor } from '../editor/QueryEditor'
import type { EngineId, ExecEvent } from '../types'
import { Icon, Panel, ResultTable, Sim } from '../ui'

interface Challenge { id: string; engine: EngineId; title: string; task: string; start: string; ref: string; ordered?: boolean; hints: string[]; level: string }

export const CHALLENGES: Challenge[] = [
  { id: 'oos', engine: 'pg', level: 'Basics', title: 'Out of stock', task: 'List the names of products with no stock left.', start: 'SELECT name\nFROM products\nWHERE ', ref: 'SELECT name FROM products WHERE stock = 0', hints: ['Filter rows with WHERE.', 'Which column holds the stock count?', 'WHERE stock = 0'] },
  { id: 'city', engine: 'pg', level: 'Joins', title: 'Orders per city', task: 'For each customer city, count how many orders were placed.', start: 'SELECT c.city, COUNT(*) AS orders\nFROM orders o\n', ref: 'SELECT c.city, COUNT(*) AS orders FROM orders o JOIN customers c ON c.id = o.cust_id GROUP BY c.city', hints: ['Orders only know cust_id. You need the customers table for the city.', 'JOIN customers c ON c.id = o.cust_id', 'Finish with GROUP BY c.city'] },
  { id: 'never', engine: 'pg', level: 'Joins', title: 'Customers who never ordered', task: 'Find the names of customers who have no orders at all.', start: 'SELECT c.name\nFROM customers c\nJOIN orders o ON o.cust_id = c.id;', ref: 'SELECT c.name FROM customers c LEFT JOIN orders o ON o.cust_id = c.id WHERE o.id IS NULL', hints: ['An inner JOIN keeps only customers that have a matching order: the opposite of what you want.', 'A LEFT JOIN keeps every customer and fills the order side with NULL when there is no match.', 'LEFT JOIN orders o ON o.cust_id = c.id WHERE o.id IS NULL'] },
  { id: 'top3', engine: 'pg', level: 'Aggregates', title: 'Top 3 products by revenue', task: 'Show product name and revenue (price × qty summed over orders), highest first, top 3 only.', start: 'SELECT p.name, SUM(p.price * o.qty) AS revenue\nFROM orders o\nJOIN products p ON p.id = o.prod_id\n', ref: 'SELECT p.name, SUM(p.price * o.qty) AS revenue FROM orders o JOIN products p ON p.id = o.prod_id GROUP BY p.name ORDER BY revenue DESC LIMIT 3', ordered: true, hints: ['Aggregate per product with GROUP BY.', 'Sort with ORDER BY revenue DESC.', 'Keep three rows with LIMIT 3.'] },
  { id: 'pending', engine: 'mongo', level: 'Documents', title: 'Big pending orders', task: 'Find pending orders with a total above 40.', start: 'db.orders.find({ status: "pending" })', ref: 'db.orders.find({ status: "pending", total: { $gt: 40 } })', hints: ['Add a second condition to the same filter object.', 'Comparison operators look like { $gt: 40 }.', '{ status: "pending", total: { $gt: 40 } }'] },
  { id: 'fof', engine: 'neo', level: 'Graphs', title: 'Friends of friends', task: 'Return the names of people two FRIEND hops away from Ana (not Ana herself).', start: 'MATCH (a:Person {name: "Ana"})-[:FRIEND]-(f)\nRETURN f.name', ref: 'MATCH (a:Person {name: "Ana"})-[:FRIEND]-(f)-[:FRIEND]-(fof) WHERE fof.name <> "Ana" RETURN DISTINCT fof.name', hints: ['Extend the pattern with another -[:FRIEND]-(fof) hop.', 'Ana is a friend of her friends, so filter her out with WHERE.', 'Use RETURN DISTINCT in case two paths reach the same person.'] },
  { id: 'lb', engine: 'redis', level: 'Key-value', title: 'Leaderboard top 2', task: 'Return the two biggest buyers with their scores from the top:buyers sorted set, highest first.', start: 'ZRANGE top:buyers 0 1', ref: 'ZREVRANGE top:buyers 0 1 WITHSCORES', ordered: true, hints: ['ZRANGE sorts from low to high.', 'There is a command that reads a sorted set from high to low.', 'Add WITHSCORES to include the scores.'] },
]

const READONLY: Record<string, RegExp> = { pg: /^\s*(SELECT|WITH)\b/i, mongo: /\.(find|findOne|countDocuments)\(/, neo: /\bRETURN\b/i, redis: /^\s*(Z(REV)?RANGE|GET|HGETALL|LRANGE|HGET|KEYS|TTL)\b/i }
const resultOf = (evs: ExecEvent[]) => evs.find(e => e.type === 'result') as Extract<ExecEvent, { type: 'result' }> | undefined
const errOf = (evs: ExecEvent[]) => (evs.find(e => e.type === 'error') as any)?.message as string | undefined
const norm = (engine: EngineId, r: any[][]) => (engine === 'redis' ? r.map(x => [x[1]]) : r).map(x => JSON.stringify(x.map(v => (typeof v === 'number' ? +v.toFixed(2) : v))))

function explain(c: Challenge, q: string, evs: ExecEvent[]) {
  const steps = evs.filter(e => e.type === 'step').map((e: any) => e.label)
  const out: string[] = []
  out.push(`Your query runs in ${steps.length} steps: ${steps.slice(0, 5).join(' → ')}${steps.length > 5 ? ' → …' : ''}.`)
  if (c.engine === 'pg') {
    if (/\bJOIN\b/i.test(q) && !/\bLEFT\s+JOIN\b/i.test(q) && c.id === 'never') out.push('An inner JOIN only keeps customers who have at least one matching order, so the people you are looking for are dropped before anything else happens.')
    if (/\b(COUNT|SUM|AVG)\s*\(/i.test(q) && !/\bGROUP\s+BY\b/i.test(q) && /,/.test(q.split(/FROM/i)[0])) out.push('You mix an aggregate with a plain column but have no GROUP BY, so PostgreSQL would not know which group each value belongs to.')
    if (steps.some(s => s.startsWith('Seq Scan'))) out.push('There is a Seq Scan, meaning every row of that table is checked. On a table this small that is fine; on millions of rows an index on the filter column would matter.')
  }
  if (c.engine === 'mongo' && steps.some(s => s.startsWith('COLLSCAN'))) out.push('This is a COLLSCAN: every document is examined because no index covers the filter field.')
  if (c.engine === 'redis' && /ZRANGE/i.test(q)) out.push('ZRANGE returns members from the lowest score up. For a leaderboard you usually want the highest first.')
  return out
}

export function Challenges() {
  const [ci, setCi] = useState(0)
  const c = CHALLENGES[ci]
  const [code, setCode] = useState<Record<string, string>>({})
  const [res, setRes] = useState<{ ok: boolean; msg: string; rows?: any[][]; cols?: string[] } | null>(null)
  const [hint, setHint] = useState(0)
  const [tutor, setTutor] = useState<{ lines: string[]; source: string } | null>(null)
  const [solved, setSolved] = useState<Set<string>>(new Set(['oos']))
  const [busy, setBusy] = useState(false)
  const q = code[c.id] ?? c.start
  const lang = LANG[c.engine] ?? 'sql'
  const validate = useCallback((t: string, signal?: AbortSignal) => api.validate(c.engine, t, signal), [c.engine])

  const pick = (i: number) => { setCi(i); setRes(null); setHint(0); setTutor(null) }
  const check = async () => {
    if (busy) return
    setTutor(null)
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
  const askTutor = async () => {
    if (busy) return
    setBusy(true)
    try {
      const evs = await api.execute(c.engine, q)
      const e = errOf(evs)
      const ruleBased = e ? [`Your query fails with: ${e}`, 'Fix that first. Hover the red squiggle in the editor for details.'] : explain(c, q, evs)
      if (!IS_LIVE) { setTutor({ lines: ruleBased, source: 'rule-based in the mockup' }); return }
      try {
        const r = await live.tutor.explain({ engine: c.engine, query: q, task: c.task, challengeTitle: c.title, reference: c.ref, check: res?.msg, events: evs })
        setTutor({ lines: r.text.split(/\n\s*\n/).filter(Boolean), source: `Claude · ${r.model}` })
      } catch (err: any) {
        setTutor({ lines: [...ruleBased, `(The AI tutor isn't available: ${String(err?.message ?? err).replace(/\.+$/, '')}. This is the built-in rule-based explanation.)`], source: 'rule-based · live plan' })
      }
    } finally {
      setBusy(false)
    }
  }
  const byLevel = CHALLENGES.reduce((m, x, i) => { (m[x.level] ??= []).push([x, i]); return m }, {} as Record<string, [Challenge, number][]>)

  return (
    <div className="sandbox" style={{ gridTemplateColumns: 'minmax(220px, 300px) minmax(0, 1fr)' }}>
      <Panel kicker="packs" title={`${solved.size} of ${CHALLENGES.length} solved`}>
        <div className="chlist stack" style={{ gap: 2 }}>
          {Object.entries(byLevel).map(([lv, list]) => (
            <div key={lv}>
              <div className="navh" style={{ padding: '8px 4px 4px' }}>{lv}</div>
              {list.map(([x, i]) => (
                <button key={x.id} className={i === ci ? 'on' : ''} onClick={() => pick(i)}>
                  <Icon n={solved.has(x.id) ? 'check_circle' : 'radio_button_unchecked'} style={{ color: solved.has(x.id) ? 'var(--mint)' : 'var(--faint)' }} />
                  <span style={{ flex: 1 }}>{x.title}</span>
                  <span className="dot" style={{ background: info(x.engine).color }} title={info(x.engine).engine} />
                </button>
              ))}
            </div>
          ))}
        </div>
      </Panel>
      <div className="stack">
        <Panel kicker={`${info(c.engine).engine} · ${c.level}`} title={c.title} pad={false}
          right={IS_LIVE ? <span className="tpill mono" style={{ color: 'var(--mint)' }}>{info(c.engine).engine} live</span> : undefined}>
          <div className="pb"><p style={{ margin: 0, fontSize: 15 }}>{c.task}</p></div>
          <div className="editor-wrap">
            <QueryEditor key={c.id} path={`ch-${c.id}`} lang={lang} value={q} onChange={v => setCode(s => ({ ...s, [c.id]: v }))} onRun={() => check()} validate={validate} height={150} />
          </div>
          <div className="edbar">
            <button className="primary" disabled={busy} onClick={check}><Icon n="task_alt" />{busy ? 'Working…' : 'Check'}</button>
            <button onClick={() => setHint(h => Math.min(c.hints.length, h + 1))} disabled={hint >= c.hints.length}><Icon n="lightbulb" />Hint {hint ? `(${hint}/${c.hints.length})` : ''}</button>
            <button disabled={busy} onClick={askTutor}><Icon n="auto_awesome" />Explain my query</button>
            <span className="grow" />
            <button className="ghost" onClick={() => { setCode(s => ({ ...s, [c.id]: c.ref })); setRes(null) }}>Show solution</button>
          </div>
        </Panel>
        {hint > 0 && <Panel kicker="hints">{c.hints.slice(0, hint).map((h, i) => <div key={i} className="row" style={{ gap: 8, marginBottom: 4 }}><Icon n="lightbulb" style={{ color: 'var(--gold)' }} />{h}</div>)}</Panel>}
        {tutor && (
          <div className="tutor">
            <div className="row" style={{ marginBottom: 6 }}><Icon n="auto_awesome" style={{ color: 'var(--lilac)' }} /><b>Tutor</b><span className="grow" /><Sim>{tutor.source}</Sim></div>
            {tutor.lines.map((t, i) => <p key={i} style={{ margin: '4px 0' }}>{t}</p>)}
          </div>
        )}
        {res && (
          <Panel kicker="check" title={res.ok ? 'Passed' : 'Try again'} right={<Icon n={res.ok ? 'check_circle' : 'cancel'} style={{ color: res.ok ? 'var(--mint)' : 'var(--coral)', fontSize: 22 }} />}>
            <p style={{ marginTop: 0 }}>{res.msg}</p>
            {res.rows && res.cols && <ResultTable columns={res.cols} rows={res.rows} />}
          </Panel>
        )}
      </div>
    </div>
  )
}
