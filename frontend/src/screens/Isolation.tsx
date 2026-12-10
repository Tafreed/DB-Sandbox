import { useState } from 'react'
import { IS_LIVE } from '../data/api'
import { API_URL, OfflineError, live } from '../data/live'
import { TxLab, type Level, type StepOut } from '../data/mock/txlab'
import { Icon, LiveBadge, Panel, Sim } from '../ui'
import { PlainList } from '../exec/PlainWords'
import { plainTx } from '../exec/narrate'

const LEVELS: Level[] = ['READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE']
type Anomaly = { name: string; what: string; steps: ['T1' | 'T2', string][]; happened(log: StepOut[]): boolean }

const msgs = (log: StepOut[], tx: string, re: RegExp) => log.filter(l => l.tx === tx && re.test(l.stmt)).map(l => l.message)
const ANOMALIES: Anomaly[] = [
  {
    name: 'Dirty read', what: 'Reading another transaction’s uncommitted change.',
    steps: [['T1', 'BEGIN'], ['T1', 'UPDATE accounts SET balance = 0 WHERE id = 1'], ['T2', 'BEGIN'], ['T2', 'SELECT balance FROM accounts WHERE id = 1'], ['T1', 'ROLLBACK'], ['T2', 'COMMIT']],
    happened: log => msgs(log, 'T2', /^SELECT/).some(m => m.includes('balance = 0')),
  },
  {
    name: 'Non-repeatable read', what: 'Reading the same row twice and getting different values.',
    steps: [['T1', 'BEGIN'], ['T1', 'SELECT balance FROM accounts WHERE id = 1'], ['T2', 'BEGIN'], ['T2', 'UPDATE accounts SET balance = 50 WHERE id = 1'], ['T2', 'COMMIT'], ['T1', 'SELECT balance FROM accounts WHERE id = 1'], ['T1', 'COMMIT']],
    happened: log => { const m = msgs(log, 'T1', /^SELECT/); return m.length === 2 && m[0] !== m[1] },
  },
  {
    name: 'Phantom read', what: 'Running the same query twice and seeing new rows appear.',
    steps: [['T1', 'BEGIN'], ['T1', "SELECT count(*) FROM customers WHERE city = 'Austin'"], ['T2', 'BEGIN'], ['T2', "INSERT INTO customers (id, name, city) VALUES (3, 'Dee', 'Austin')"], ['T2', 'COMMIT'], ['T1', "SELECT count(*) FROM customers WHERE city = 'Austin'"], ['T1', 'COMMIT']],
    happened: log => { const m = msgs(log, 'T1', /^SELECT/); return m.length === 2 && m[0] !== m[1] },
  },
  {
    name: 'Lost update', what: 'Two read-modify-write cycles where one overwrites the other.',
    steps: [['T1', 'BEGIN'], ['T2', 'BEGIN'], ['T1', 'SELECT stock FROM products WHERE id = 11'], ['T2', 'SELECT stock FROM products WHERE id = 11'], ['T1', 'UPDATE products SET stock = 4 WHERE id = 11'], ['T1', 'COMMIT'], ['T2', 'UPDATE products SET stock = 4 WHERE id = 11'], ['T2', 'COMMIT']],
    happened: log => log.filter(l => l.stmt === 'COMMIT' && l.status === 'ok' && l.message.startsWith('COMMIT')).length === 2,
  },
  {
    name: 'Write skew', what: 'Two transactions each check a rule, then change different rows and break it together.',
    steps: [['T1', 'BEGIN'], ['T2', 'BEGIN'], ['T1', 'SELECT count(*) FROM doctors WHERE on_call = true'], ['T2', 'SELECT count(*) FROM doctors WHERE on_call = true'], ['T1', 'UPDATE doctors SET on_call = false WHERE id = 1'], ['T2', 'UPDATE doctors SET on_call = false WHERE id = 2'], ['T1', 'COMMIT'], ['T2', 'COMMIT']],
    happened: log => log.filter(l => l.stmt === 'COMMIT' && l.status === 'ok' && l.message.startsWith('COMMIT')).length === 2,
  },
]

async function runCase(level: Level, a: Anomaly): Promise<{ allowed: boolean; log: StepOut[] }> {
  if (IS_LIVE) {
    const res = await live.concurrency.isolationMatrix({ level, anomaly: a.name })
    const cell = res.cells[0]
    return { allowed: !!cell?.allowed, log: (cell?.log as StepOut[]) ?? [] }
  }
  const L = new TxLab()
  for (const [tx, s] of a.steps) {
    L.run(tx, s === 'BEGIN' ? `BEGIN ISOLATION LEVEL ${level}` : s)
    await Promise.resolve(); await Promise.resolve()
  }
  return { allowed: a.happened(L.log), log: [...L.log] }
}

export function Isolation() {
  const [cells, setCells] = useState<Record<string, { allowed: boolean; log: StepOut[] } | 'running'>>({})
  const [sel, setSel] = useState<[number, number] | null>(null)
  const [detailTab, setDetailTab] = useState<'plain' | 'sql'>('plain')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const formatErr = (e: any) =>
    e instanceof OfflineError
      ? `${e.message} Start the backend with: cd backend && uv run uvicorn app.main:app --port ${new URL(API_URL).port || 8000}`
      : (e?.message || 'Failed to run isolation test.')

  const runAll = async () => {
    setBusy(true); setErr(null); setCells({})
    try {
      for (let i = 0; i < LEVELS.length; i++) for (let j = 0; j < ANOMALIES.length; j++) {
        setCells(c => ({ ...c, [`${i}${j}`]: 'running' }))
        if (!IS_LIVE) await new Promise(r => setTimeout(r, 180))
        const r = await runCase(LEVELS[i], ANOMALIES[j])
        setCells(c => ({ ...c, [`${i}${j}`]: r }))
      }
    } catch (e: any) {
      setErr(formatErr(e))
      setCells(c => {
        const cleaned = { ...c }
        for (const k of Object.keys(cleaned)) if (cleaned[k] === 'running') delete cleaned[k]
        return cleaned
      })
    } finally {
      setBusy(false)
    }
  }

  const pick = async (i: number, j: number) => {
    setSel([i, j])
    if (!cells[`${i}${j}`] || cells[`${i}${j}`] === 'running') {
      setErr(null)
      setCells(c => ({ ...c, [`${i}${j}`]: 'running' }))
      try {
        const r = await runCase(LEVELS[i], ANOMALIES[j])
        setCells(c => ({ ...c, [`${i}${j}`]: r }))
      } catch (e: any) {
        setErr(formatErr(e))
        setCells(c => { const next = { ...c }; delete next[`${i}${j}`]; return next })
      }
    }
  }

  const cur = sel && cells[`${sel[0]}${sel[1]}`]
  return (
    <div className="stack">
      <Panel
        kicker="experiment"
        title="Which anomalies does each isolation level allow?"
        right={
          <div className="row">
            {IS_LIVE ? <LiveBadge /> : <Sim>engine simulated</Sim>}
            <button className="primary" onClick={runAll} disabled={busy}><Icon n="play_arrow" />Run all 15 races</button>
          </div>
        }
      >
        <p className="muted" style={{ margin: '0 0 14px' }}>
          Click any cell to run that two-transaction race through {IS_LIVE ? 'two live PostgreSQL connections' : 'the lab engine'}, or run all 15 at once.
        </p>
        {err && <div className="errbox" style={{ marginBottom: 12 }}><Icon n="error" /><span>{err}</span></div>}
        <div style={{ overflowX: 'auto' }}>
          <table className="matrix">
            <thead><tr><th className="lv">Isolation level</th>{ANOMALIES.map(a => <th key={a.name} title={a.what}>{a.name}</th>)}</tr></thead>
            <tbody>
              {LEVELS.map((lv, i) => (
                <tr key={lv}>
                  <th className="lv mono" style={{ fontSize: 12.5, whiteSpace: 'nowrap' }}>{lv.toLowerCase()}</th>
                  {ANOMALIES.map((a, j) => {
                    const c = cells[`${i}${j}`]
                    const isSel = sel?.[0] === i && sel?.[1] === j
                    return (
                      <td key={a.name}>
                        <button className={'cell' + (c && c !== 'running' ? (c.allowed ? ' al' : ' pv') : '') + (isSel ? ' sel' : '')} onClick={() => pick(i, j)}>
                          {c === 'running' ? 'running…' : c ? (c.allowed ? 'allowed' : 'prevented') : 'test'}
                        </button>
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="legend" style={{ marginTop: 10 }}>
          <span><i style={{ background: 'color-mix(in srgb, var(--coral) 35%, transparent)' }} />allowed: the anomaly happened</span>
          <span><i style={{ background: 'color-mix(in srgb, var(--mint) 35%, transparent)' }} />prevented: blocked, retried or errored</span>
        </div>
      </Panel>

      {sel && (
        <Panel
          kicker={LEVELS[sel[0]].toLowerCase()}
          title={ANOMALIES[sel[1]].name}
          right={
            <div className="row">
              {cur && cur !== 'running' && (
                <span className={'stpill ' + (cur.allowed ? 'st-aborted' : 'st-committed')}>
                  {cur.allowed ? 'anomaly happened' : 'prevented'}
                </span>
              )}
              <div className="seg">
                <button type="button" className={detailTab === 'plain' ? 'on' : ''} onClick={() => setDetailTab('plain')}>Plain words</button>
                <button type="button" className={detailTab === 'sql' ? 'on' : ''} onClick={() => setDetailTab('sql')}>SQL timeline</button>
              </div>
            </div>
          }
        >
          <p className="muted" style={{ marginTop: 0 }}>{ANOMALIES[sel[1]].what}</p>
          {cur === 'running' && <div className="empty">Running two-transaction race…</div>}
          {cur && cur !== 'running' && (
            <>
              <div className={'inshort' + (cur.allowed ? ' bad' : '')}>
                <div className="kicker" style={{ marginBottom: 4 }}>Outcome</div>
                {cur.allowed
                  ? `At ${LEVELS[sel[0]].toLowerCase()}, this can happen to you: ${ANOMALIES[sel[1]].what.charAt(0).toLowerCase() + ANOMALIES[sel[1]].what.slice(1)} Your app has to guard against it itself, for example with SELECT … FOR UPDATE or a stricter isolation level.`
                  : `At ${LEVELS[sel[0]].toLowerCase()}, PostgreSQL protects you from this automatically.`}
              </div>
              {detailTab === 'plain' ? (
                <PlainList items={cur.log.map(plainTx)} empty="" now={-1} />
              ) : (
                <div className="stack" style={{ gap: 8 }}>
                  {cur.log.map((l, k) => (
                    <div key={k} className={'logl ' + l.status}>
                      <b style={{ color: l.tx === 'T1' ? 'var(--lilac)' : 'var(--sky)' }}>{l.tx}</b>
                      <div>
                        <div>{l.stmt}</div>
                        <div className="muted" style={{ color: l.status === 'error' ? 'var(--coral)' : l.status === 'waiting' ? 'var(--gold)' : undefined }}>→ {l.message}</div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </Panel>
      )}
    </div>
  )
}
