import { useStore } from '../store'
import { fmtMs } from '../data/mock/timing'
import { IS_LIVE } from '../data/api'
import { Icon, Metric, Panel, ResultTable, Sim } from '../ui'

export function ExecPanel({ bare = false, hideResult = false }: { bare?: boolean; hideResult?: boolean }) {
  const { steps, metrics, result, error, running, speed, setSpeed } = useStore()
  const total = steps.reduce((a, s) => a + s.ms, 0)

  const planBody = (
    <>
      <div className="metrics" style={{ marginBottom: 16 }}>
        <Metric keyM icon="timer" label="Time taken" value={steps.length ? fmtMs(total) : '—'} />
        <Metric icon="search" label="Rows examined" value={metrics ? metrics.examined.toLocaleString() : running ? '…' : '—'} />
        <Metric icon="output" label="Rows out / affected" value={metrics ? metrics.out.toLocaleString() : running ? '…' : '—'} />
        <Metric icon="lock" label="Locks" small value={metrics ? metrics.locks : running ? '…' : '—'} />
      </div>
      {steps.length === 0 && !error && <div className="empty">Run a query to watch each step of the plan.<br /><span className="faint">Ctrl/Cmd + Enter runs · add Shift to explain only</span></div>}
      <ol className="steps" style={{ gap: 2 }}>
        {steps.map((s, i) => (
          <div key={i} style={{ display: 'contents' }}>
            {i > 0 && (
              <div className={'step-conn' + (s.state === 'cur' || s.state === 'done' ? ' on' : '')} aria-hidden="true">
                <Icon n="south" style={{ fontSize: 14 }} />
              </div>
            )}
            <li className={'step ' + s.state}>
              <span className="n">{String(i + 1).padStart(2, '0')}</span>
              <div>
                <div className="lbl">{s.label}</div>
                {s.detail && <div className="det">{s.detail}</div>}
              </div>
              <span className="t">{s.state === 'cur' ? '…' : fmtMs(s.ms)}</span>
              {s.state === 'done' && total > 0 && <div className="bar"><i style={{ width: `${Math.max(2, (s.ms / total) * 100)}%` }} /></div>}
            </li>
          </div>
        ))}
      </ol>
      {error && <div className="errbox" style={{ marginTop: 12 }}><Icon n="error" /><span>{error}</span></div>}
      {metrics?.note && !error && <div className="note" style={{ marginTop: 12 }}>{metrics.note}</div>}
      {steps.length > 0 && !IS_LIVE && <div className="row" style={{ marginTop: 12 }}><Sim>timings simulated</Sim><span className="faint" style={{ fontSize: 11.5 }}>The real app reads them from EXPLAIN ANALYZE, explain(), PROFILE and SLOWLOG.</span></div>}
    </>
  )

  if (bare) return planBody

  return (
    <div className="stack">
      <Panel title="Execution" kicker="plan" glow={running}
        right={<div className="row"><span className="faint" style={{ fontSize: 12 }}>Replay</span><div className="seg">{[0.5, 1, 2, 4].map(x => <button key={x} className={speed === x ? 'on' : ''} onClick={() => setSpeed(x)}>{x}×</button>)}</div></div>}>
        {planBody}
      </Panel>
      {!hideResult && result && (
        <Panel title="Result" kicker={`${result.rows.length} row${result.rows.length === 1 ? '' : 's'}`} pad>
          {result.rows.length ? <ResultTable columns={result.columns} rows={result.rows} /> : <div className="empty">0 rows</div>}
        </Panel>
      )}
    </div>
  )
}
