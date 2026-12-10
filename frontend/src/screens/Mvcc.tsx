import { useReducer, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { TxLab } from '../data/mock/txlab'
import { Icon, Metric, Panel, Sim } from '../ui'

export function Mvcc() {
  const lab = useRef<TxLab>(null as any)
  const [, bump] = useReducer(x => x + 1, 0)
  const [msg, setMsg] = useState('Press Update to create a new row version.')
  if (!lab.current) { lab.current = new TxLab(); lab.current.onUpdate = bump }
  const L = lab.current
  const T1 = L.tx.T1, T2 = L.tx.T2
  const rows = L.table('products').rows
  const all = rows.flatMap(r => r.versions.map(v => ({ r, v, st: L.versionState(v) })))
  const live = all.filter(x => x.st.tone === 'live').length
  const dead = all.filter(x => x.st.tone === 'dead' || x.st.tone === 'aborted').length
  const act = (f: () => string) => { setMsg(f()); bump() }
  const readerView = T1.status === 'active' && T1.snap ? rows.map(r => r.versions.find(v => L.visible(v, T1.snap!, T1.xid))?.data).filter(Boolean) : null

  return (
    <div className="stack">
      <Panel kicker="experiment" title="See every row version PostgreSQL keeps" right={<Sim>engine simulated</Sim>}>
        <div className="row" style={{ marginBottom: 12 }}>
          <button className="primary" onClick={() => act(() => { const r = L.auto('UPDATE products SET stock = stock - 1 WHERE id = 11'); return r.status === 'ok' ? `xid ${r.xid} wrote a new version of Mouse. The old one got xmax = ${r.xid}.` : r.message })}><Icon n="edit" />UPDATE products SET stock = stock - 1 WHERE id = 11</button>
          <button onClick={() => act(() => { const { removed, kept } = L.vacuum('products'); return `VACUUM removed ${removed} dead version${removed === 1 ? '' : 's'}` + (kept ? `, kept ${kept} that an open snapshot can still see.` : '.') })}><Icon n="cleaning_services" />VACUUM products</button>
          <button className="ghost" onClick={() => { lab.current = null as any; setMsg('Reset.'); bump() }}><Icon n="restart_alt" />Reset</button>
        </div>
        <div className="row" style={{ marginBottom: 12 }}>
          {T1.status !== 'active'
            ? <button onClick={() => act(() => { L.run('T1', 'BEGIN ISOLATION LEVEL REPEATABLE READ'); L.run('T1', 'SELECT stock FROM products WHERE id = 11'); return `T1 opened a repeatable-read snapshot (xid ${L.tx.T1.xid}). Update a few times, then VACUUM.` })}><Icon n="visibility" />Open a long-running reader (T1)</button>
            : <button onClick={() => act(() => { L.run('T1', 'COMMIT'); return 'T1 finished. Its snapshot is gone, so VACUUM can reclaim everything dead now.' })}><Icon n="check" />Finish reader T1</button>}
          {T2.status !== 'active'
            ? <button onClick={() => act(() => { L.run('T2', 'BEGIN'); L.run('T2', 'UPDATE products SET stock = 0 WHERE id = 10'); return `T2 (xid ${L.tx.T2.xid}) changed Keyboard but hasn't committed. Others still see the old version.` })}><Icon n="hourglass_top" />Uncommitted update (T2)</button>
            : <>
              <button onClick={() => act(() => { L.run('T2', 'COMMIT'); return 'T2 committed. Its version is now live.' })}><Icon n="check" />Commit T2</button>
              <button onClick={() => act(() => { L.run('T2', 'ROLLBACK'); return 'T2 rolled back. Its version stays on the page as garbage until VACUUM.' })}><Icon n="undo" />Roll back T2</button>
            </>}
        </div>
        <div className="note">{msg}</div>
      </Panel>

      <div className="metrics" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))' }}>
        <Metric label="Live tuples" value={live} icon="check_circle" />
        <Metric keyM label="Dead tuples" value={dead} icon="delete_sweep" />
        <Metric label="Line pointers used" value={all.length} icon="view_list" />
        <Metric label="Open snapshots" value={[T1, T2].filter(t => t.status === 'active').length} icon="photo_camera" />
      </div>

      <Panel kicker="heap page 0" title="products: every version on the page" pad>
        <div className="ver faint" style={{ background: 'transparent', border: 0 }}><span>ctid</span><span>xmin</span><span>xmax</span><span>row data</span><span>state</span></div>
        <div className="stack" style={{ gap: 6 }}>
          <AnimatePresence initial={false}>
            {all.map(({ v, st }) => (
              <motion.div key={v.ctid} layout initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, x: 30 }} className={'ver ' + st.tone}>
                <span>{v.ctid}</span><span>{v.xmin}</span><span>{v.xmax ?? 0}</span>
                <span>{Object.entries(v.data).map(([k, x]) => `${k}=${x}`).join('  ')}</span>
                <span style={{ color: st.tone === 'live' ? 'var(--mint)' : st.tone === 'pending' ? 'var(--gold)' : 'var(--faint)' }}>{st.label}</span>
              </motion.div>
            ))}
          </AnimatePresence>
        </div>
        <p className="faint" style={{ fontSize: 12.5, marginBottom: 0 }}>A version is visible to a snapshot when its <span className="mono">xmin</span> committed before the snapshot and its <span className="mono">xmax</span> did not. UPDATE never overwrites: it adds a version and stamps the old one.</p>
      </Panel>

      {readerView && (
        <Panel kicker={`T1 · xid ${T1.xid}`} title="What the long-running reader still sees">
          <div className="mono" style={{ fontSize: 12.5 }}>{readerView.map((d: any) => `${d.name}: stock ${d.stock}`).join('   ·   ')}</div>
          <p className="faint" style={{ fontSize: 12.5, marginBottom: 0 }}>Its snapshot was taken before your later updates, so it keeps reading the older versions. That's also why VACUUM can't remove them yet.</p>
        </Panel>
      )}
    </div>
  )
}
