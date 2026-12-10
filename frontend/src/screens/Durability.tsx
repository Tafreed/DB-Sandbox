import { useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { Icon, Panel, Sim } from '../ui'

type Rec = { lsn: number; tx: string; kind: 'insert' | 'commit' | 'checkpoint'; id?: number; flushed: boolean }
type RowT = { id: number; tx: string }
interface S {
  server: 'up' | 'down' | 'recovering'
  sync: boolean
  buffer: RowT[]; dirty: boolean
  disk: RowT[]
  wal: Rec[]
  committed: Set<string>
  aborted: Set<string>
  active: Set<string>
  ckpt: number
  redo: number | null
  log: string[]
  lsn: number
}
const init = (): S => ({
  server: 'up', sync: true, buffer: [{ id: 100, tx: 'boot' }, { id: 101, tx: 'boot' }], dirty: false,
  disk: [{ id: 100, tx: 'boot' }, { id: 101, tx: 'boot' }],
  wal: [{ lsn: 0x3000, tx: '-', kind: 'checkpoint', flushed: true }], committed: new Set(['boot']), aborted: new Set(), active: new Set(),
  ckpt: 0x3000, redo: null, log: ['Server started. Orders 100 and 101 are committed and checkpointed.'], lsn: 0x3000,
})
const hex = (n: number) => '0/' + n.toString(16).toUpperCase()

export function Durability() {
  const [s, setS] = useState<S>(init)
  const up = s.server === 'up'
  const mut = (f: (d: S) => void) => setS(prev => { const d: S = { ...prev, buffer: [...prev.buffer], disk: [...prev.disk], wal: prev.wal.map(r => ({ ...r })), committed: new Set(prev.committed), aborted: new Set(prev.aborted), active: new Set(prev.active), log: [...prev.log] }; f(d); return d })
  const rec = (d: S, r: Omit<Rec, 'lsn' | 'flushed'>) => { d.lsn += 0x48; d.wal.push({ ...r, lsn: d.lsn, flushed: false }) }
  const flush = (d: S, upTo = Infinity) => d.wal.forEach(r => { if (r.lsn <= upTo) r.flushed = true })

  const t1Insert = () => mut(d => { d.active.add('T1'); rec(d, { tx: 'T1', kind: 'insert', id: 500 }); d.buffer.push({ id: 500, tx: 'T1' }); d.dirty = true; d.log.push('T1: BEGIN; INSERT order 500. The WAL record sits in memory; nothing is on disk yet.') })
  const t1Commit = () => mut(d => { rec(d, { tx: 'T1', kind: 'commit' }); d.active.delete('T1'); d.committed.add('T1'); if (d.sync) { flush(d); d.log.push('T1: COMMIT. The WAL was flushed to disk (fsync) before COMMIT returned.') } else d.log.push('T1: COMMIT returned at once. synchronous_commit is off, so the WAL is still in memory.') })
  const t2 = () => mut(d => {
    rec(d, { tx: 'T2', kind: 'insert', id: 501 }); d.buffer.push({ id: 501, tx: 'T2' }); d.dirty = true
    rec(d, { tx: 'T2', kind: 'commit' }); d.committed.add('T2')
    if (d.sync) { flush(d, d.lsn); d.log.push('T2: INSERT order 501; COMMIT. Commit waited for the WAL flush. The data page itself is still only in memory.') }
    else d.log.push('T2: INSERT order 501; COMMIT. The client was told "committed" but the WAL has not reached disk yet.')
  })
  const walWriter = () => mut(d => { flush(d); d.log.push('WAL writer flushed everything in the WAL buffer to disk.') })
  const checkpoint = () => mut(d => { d.disk = [...d.buffer]; d.dirty = false; rec(d, { tx: '-', kind: 'checkpoint' }); flush(d); d.ckpt = d.lsn; d.log.push(`CHECKPOINT at ${hex(d.lsn)}: dirty pages written to the data files. Recovery can start from here.`) })
  const crash = () => mut(d => {
    const lost = d.wal.filter(r => !r.flushed)
    d.wal = d.wal.filter(r => r.flushed); d.buffer = []; d.server = 'down'
    d.log.push(`kill -9: the server died. Memory is gone${lost.length ? `, including ${lost.length} WAL record${lost.length > 1 ? 's' : ''} that never reached disk` : ''}.`)
  })
  const restart = async () => {
    mut(d => { d.server = 'recovering'; d.buffer = [...d.disk]; d.committed = new Set(['boot', ...d.wal.filter(r => r.kind === 'commit' && r.lsn <= d.ckpt).map(r => r.tx)]); d.log.push(`Startup: database was not shut down cleanly. Redo starts at checkpoint ${hex(d.ckpt)}.`) })
    const recs = s.wal.filter(r => r.flushed && r.lsn > s.ckpt)
    for (const r of recs) {
      await new Promise(res => setTimeout(res, 750))
      mut(d => {
        d.redo = r.lsn
        if (r.kind === 'insert' && !d.buffer.find(x => x.id === r.id)) d.buffer.push({ id: r.id!, tx: r.tx })
        if (r.kind === 'commit') d.committed.add(r.tx)
        d.log.push(`redo ${hex(r.lsn)}: ${r.kind === 'insert' ? `re-insert order ${r.id} for ${r.tx}` : r.kind === 'commit' ? `${r.tx} committed` : 'checkpoint'}`)
      })
    }
    await new Promise(res => setTimeout(res, 750))
    mut(d => {
      const txs = new Set(d.buffer.map(r => r.tx))
      txs.forEach(t => { if (!d.committed.has(t)) d.aborted.add(t) })
      d.active.clear(); d.redo = null; d.server = 'up'
      d.log.push(`Redo done. ${[...d.aborted].length ? [...d.aborted].join(', ') + ' never committed, so its rows are marked aborted and stay invisible. ' : ''}Database is ready.`)
    })
  }
  const visible = (rows: RowT[]) => rows.filter(r => s.committed.has(r.tx) && !s.aborted.has(r.tx))
  const rowView = (rows: RowT[], dim = false) => (
    <div className="stack" style={{ gap: 5 }}>
      <AnimatePresence initial={false}>
        {rows.map(r => {
          const ok = s.committed.has(r.tx), ab = s.aborted.has(r.tx)
          return (
            <motion.div key={r.id + r.tx} layout initial={{ opacity: 0, x: -8 }} animate={{ opacity: dim ? .5 : 1, x: 0 }} exit={{ opacity: 0 }} className="logl" style={{ gridTemplateColumns: '60px minmax(0,1fr)', borderColor: ab ? 'color-mix(in srgb, var(--coral) 50%, transparent)' : ok ? 'color-mix(in srgb, var(--mint) 45%, transparent)' : 'color-mix(in srgb, var(--gold) 50%, transparent)', textDecoration: ab ? 'line-through' : undefined }}>
              <b>{r.id}</b><span className="muted">{r.tx === 'boot' ? 'committed earlier' : `${r.tx} · ${ab ? 'aborted' : ok ? 'committed' : 'uncommitted'}`}</span>
            </motion.div>
          )
        })}
      </AnimatePresence>
      {!rows.length && <div className="empty" style={{ padding: 8 }}>empty</div>}
    </div>
  )
  return (
    <div className="stack">
      <Panel kicker="experiment" title="Pull the plug and watch the WAL save you" right={<Sim>simulated</Sim>}>
        <div className="row" style={{ marginBottom: 10 }}>
          <span className={'stpill ' + (up ? 'st-committed' : s.server === 'down' ? 'st-aborted' : 'st-waiting')}>server {s.server}</span>
          <label className="row muted" style={{ fontSize: 13 }}><input type="checkbox" checked={!s.sync} disabled={!up} onChange={e => mut(d => { d.sync = !e.target.checked; d.log.push(`SET synchronous_commit = ${d.sync ? 'on' : 'off'}`) })} />synchronous_commit = off</label>
          <span className="grow" />
          <button className="ghost" onClick={() => setS(init())}><Icon n="restart_alt" />Reset</button>
        </div>
        <div className="row">
          <button disabled={!up || s.active.has('T1') || s.committed.has('T1')} onClick={t1Insert}>1 · T1: BEGIN; INSERT 500</button>
          <button disabled={!up || s.committed.has('T2')} onClick={t2}>2 · T2: INSERT 501; COMMIT</button>
          <button disabled={!up || !s.active.has('T1')} onClick={t1Commit}>T1: COMMIT</button>
          <button disabled={!up} onClick={checkpoint}><Icon n="save" />CHECKPOINT</button>
          {!s.sync && <button disabled={!up} onClick={walWriter}><Icon n="sync" />WAL writer flush</button>}
          <button disabled={!up} onClick={crash} style={{ borderColor: 'var(--coral)', color: 'var(--coral)' }}><Icon n="bolt" />3 · Crash (kill -9)</button>
          <button className="primary" disabled={s.server !== 'down'} onClick={restart}><Icon n="power_settings_new" />4 · Restart and recover</button>
        </div>
      </Panel>
      <div className="grid3">
        <Panel kicker="memory" title="Shared buffers" right={s.dirty ? <span className="tpill" style={{ color: 'var(--gold)' }}>dirty page</span> : null}>
          {s.server === 'down' ? <div className="empty"><Icon n="memory" /> Lost in the crash</div> : rowView(s.buffer)}
        </Panel>
        <Panel kicker="pg_wal" title="Write-ahead log">
          <div className="stack" style={{ gap: 5 }}>
            {s.wal.map(r => (
              <div key={r.lsn} className="logl" style={{ gridTemplateColumns: '74px minmax(0,1fr) 20px', borderColor: s.redo === r.lsn ? 'var(--lilac)' : undefined, background: s.redo === r.lsn ? 'color-mix(in srgb, var(--violet) 18%, transparent)' : undefined }}>
                <span className="faint">{hex(r.lsn)}</span>
                <span>{r.kind === 'checkpoint' ? <b style={{ color: 'var(--lilac)' }}>CHECKPOINT</b> : r.kind === 'commit' ? <b style={{ color: 'var(--mint)' }}>{r.tx} COMMIT</b> : `${r.tx} INSERT ${r.id}`}</span>
                <Icon n={r.flushed ? 'hard_drive' : 'memory'} title={r.flushed ? 'on disk' : 'only in memory'} style={{ fontSize: 16, color: r.flushed ? 'var(--mint)' : 'var(--gold)' }} />
              </div>
            ))}
          </div>
          <div className="faint" style={{ fontSize: 11.5, marginTop: 8 }}><Icon n="hard_drive" style={{ fontSize: 14, color: 'var(--mint)' }} /> flushed to disk · <Icon n="memory" style={{ fontSize: 14, color: 'var(--gold)' }} /> WAL buffer only</div>
        </Panel>
        <Panel kicker="disk" title="Data files">
          {rowView(s.disk, true)}
          <div className="faint" style={{ fontSize: 11.5, marginTop: 8 }}>Written only at checkpoints. May hold uncommitted rows; visibility comes from the commit log.</div>
        </Panel>
      </div>
      <div className="lab2">
        <Panel kicker="client view" title="SELECT * FROM orders">
          {s.server === 'up' ? <div className="mono" style={{ fontSize: 13 }}>{visible(s.buffer).map(r => r.id).join(', ') || '(0 rows)'}</div> : <div className="errbox"><Icon n="cloud_off" />could not connect to server: Connection refused</div>}
        </Panel>
        <Panel kicker="server log" title="What happened">
          <div className="stack" style={{ gap: 4, maxHeight: 220, overflow: 'auto' }}>{s.log.map((l, i) => <div key={i} className="mono" style={{ fontSize: 12 }}><span className="faint">{String(i + 1).padStart(2, '0')} </span>{l}</div>)}</div>
        </Panel>
      </div>
    </div>
  )
}
