import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { IS_LIVE } from '../data/api'
import { API_URL, OfflineError, live } from '../data/live'
import { Icon, LiveBadge, Panel, Sim, Tabs } from '../ui'

type Rec = { lsn: number | string; tx: string; kind: 'insert' | 'commit' | 'checkpoint'; id?: number; flushed: boolean }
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
  redo: number | string | null
  log: string[]
  lsn: number
}
const init = (): S => ({
  server: 'up', sync: true, buffer: [{ id: 100, tx: 'boot' }, { id: 101, tx: 'boot' }], dirty: false,
  disk: [{ id: 100, tx: 'boot' }, { id: 101, tx: 'boot' }],
  wal: [{ lsn: 0x3000, tx: '-', kind: 'checkpoint', flushed: true }], committed: new Set(['boot']), aborted: new Set(), active: new Set(),
  ckpt: 0x3000, redo: null, log: ['Server started. Orders 100 and 101 are committed and checkpointed.'], lsn: 0x3000,
})
const fmtLsn = (n: number | string) => (typeof n === 'string' ? n : '0/' + n.toString(16).toUpperCase())

export function Durability() {
  const [s, setS] = useState<S>(init)
  const [liveS, setLiveS] = useState<any>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [tab, setTab] = useState<'storage' | 'logs'>('storage')

  useEffect(() => {
    if (!IS_LIVE) return
    setBusy(true)
    live.durability.state()
      .then(st => setLiveS(st))
      .catch((e: any) => setErr(e instanceof OfflineError ? `${e.message} Start the backend at ${API_URL}.` : (e?.message || 'Could not reach PostgreSQL.')))
      .finally(() => setBusy(false))
  }, [])

  const callLive = async (fn: () => Promise<any>) => {
    setBusy(true); setErr(null)
    try {
      const next = await fn()
      setLiveS(next)
    } catch (e: any) {
      setErr(e?.message || 'Crash lab action failed')
    } finally {
      setBusy(false)
    }
  }

  const mut = (f: (d: S) => void) => setS(prev => { const d: S = { ...prev, buffer: [...prev.buffer], disk: [...prev.disk], wal: prev.wal.map(r => ({ ...r })), committed: new Set(prev.committed), aborted: new Set(prev.aborted), active: new Set(prev.active), log: [...prev.log] }; f(d); return d })
  const rec = (d: S, r: Omit<Rec, 'lsn' | 'flushed'>) => { d.lsn += 0x48; d.wal.push({ ...r, lsn: d.lsn, flushed: false }) }
  const flush = (d: S, upTo = Infinity) => d.wal.forEach(r => { if (typeof r.lsn === 'number' && r.lsn <= upTo) r.flushed = true })

  const t1Insert = () => IS_LIVE ? callLive(() => live.durability.act('t1_insert')) : mut(d => { d.active.add('T1'); rec(d, { tx: 'T1', kind: 'insert', id: 500 }); d.buffer.push({ id: 500, tx: 'T1' }); d.dirty = true; d.log.push('T1: BEGIN; INSERT order 500. The WAL record sits in memory; nothing is on disk yet.') })
  const t1Commit = () => IS_LIVE ? callLive(() => live.durability.act('t1_commit')) : mut(d => { rec(d, { tx: 'T1', kind: 'commit' }); d.active.delete('T1'); d.committed.add('T1'); if (d.sync) { flush(d); d.log.push('T1: COMMIT. The WAL was flushed to disk (fsync) before COMMIT returned.') } else d.log.push('T1: COMMIT returned at once. synchronous_commit is off, so the WAL is still in memory.') })
  const t2 = () => IS_LIVE ? callLive(() => live.durability.act('t2_commit')) : mut(d => {
    rec(d, { tx: 'T2', kind: 'insert', id: 501 }); d.buffer.push({ id: 501, tx: 'T2' }); d.dirty = true
    rec(d, { tx: 'T2', kind: 'commit' }); d.committed.add('T2')
    if (d.sync) { flush(d, d.lsn); d.log.push('T2: INSERT order 501; COMMIT. Commit waited for the WAL flush. The data page itself is still only in memory.') }
    else d.log.push('T2: INSERT order 501; COMMIT. The client was told "committed" but the WAL has not reached disk yet.')
  })
  const walWriter = () => IS_LIVE ? callLive(() => live.durability.act('wal_flush')) : mut(d => { flush(d); d.log.push('WAL writer flushed everything in the WAL buffer to disk.') })
  const checkpoint = () => IS_LIVE ? callLive(() => live.durability.act('checkpoint')) : mut(d => { d.disk = [...d.buffer]; d.dirty = false; rec(d, { tx: '-', kind: 'checkpoint' }); flush(d); d.ckpt = d.lsn; d.log.push(`CHECKPOINT at ${fmtLsn(d.lsn)}: dirty pages written to the data files. Recovery can start from here.`) })
  const crash = () => IS_LIVE ? callLive(() => live.durability.act('crash')) : mut(d => {
    const lost = d.wal.filter(r => !r.flushed)
    d.wal = d.wal.filter(r => r.flushed); d.buffer = []; d.server = 'down'
    d.log.push(`kill -9: the server died. Memory is gone${lost.length ? `, including ${lost.length} WAL record${lost.length > 1 ? 's' : ''} that never reached disk` : ''}.`)
  })
  const restart = async () => {
    if (IS_LIVE) {
      await callLive(() => live.durability.act('restart'))
      return
    }
    mut(d => { d.server = 'recovering'; d.buffer = [...d.disk]; d.committed = new Set(['boot', ...d.wal.filter(r => r.kind === 'commit' && typeof r.lsn === 'number' && r.lsn <= d.ckpt).map(r => r.tx)]); d.log.push(`Startup: database was not shut down cleanly. Redo starts at checkpoint ${fmtLsn(d.ckpt)}.`) })
    const recs = s.wal.filter(r => r.flushed && typeof r.lsn === 'number' && r.lsn > s.ckpt)
    for (const r of recs) {
      await new Promise(res => setTimeout(res, 750))
      mut(d => {
        d.redo = r.lsn
        if (r.kind === 'insert' && !d.buffer.find(x => x.id === r.id)) d.buffer.push({ id: r.id!, tx: r.tx })
        if (r.kind === 'commit') d.committed.add(r.tx)
        d.log.push(`redo ${fmtLsn(r.lsn)}: ${r.kind === 'insert' ? `re-insert order ${r.id} for ${r.tx}` : r.kind === 'commit' ? `${r.tx} committed` : 'checkpoint'}`)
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

  const server: 'up' | 'down' | 'recovering' = IS_LIVE ? (liveS?.server ?? 'up') : s.server
  const up = server === 'up'
  const syncVal: boolean = IS_LIVE ? (liveS?.sync ?? true) : s.sync
  const dirty: boolean = IS_LIVE ? !!liveS?.dirty : s.dirty
  const bufferRows: RowT[] = IS_LIVE ? (liveS?.buffer ?? []) : s.buffer
  const diskRows: RowT[] = IS_LIVE ? (liveS?.disk ?? []) : s.disk
  const walRecs: Rec[] = IS_LIVE ? (liveS?.wal ?? []) : s.wal
  const logs: string[] = IS_LIVE ? (liveS?.log ?? []) : s.log
  const t1Active = IS_LIVE ? liveS?.t1State === 'active' : s.active.has('T1')
  const t1Committed = IS_LIVE ? liveS?.t1State === 'committed' : s.committed.has('T1')
  const t1Aborted = IS_LIVE ? liveS?.t1State === 'aborted' : s.aborted.has('T1')
  const t2Committed = IS_LIVE ? !!liveS?.t2Committed : s.committed.has('T2')

  const isCommitted = (tx: string) => tx === 'boot' || (tx === 'T1' && t1Committed) || (tx === 'T2' && t2Committed)
  const isAborted = (tx: string) => tx === 'T1' && t1Aborted

  const visibleIds: number[] = IS_LIVE
    ? (liveS?.visibleIds ?? [])
    : bufferRows.filter(r => isCommitted(r.tx) && !isAborted(r.tx)).map(r => r.id)

  const rowView = (rows: RowT[], dim = false) => (
    <div className="stack" style={{ gap: 6 }}>
      <AnimatePresence initial={false}>
        {rows.map(r => {
          const ok = isCommitted(r.tx), ab = isAborted(r.tx)
          return (
            <motion.div key={r.id + r.tx} layout initial={{ opacity: 0, x: -8 }} animate={{ opacity: dim ? .6 : 1, x: 0 }} exit={{ opacity: 0 }} className="logl" style={{ gridTemplateColumns: '64px minmax(0,1fr)', borderColor: ab ? 'color-mix(in srgb, var(--coral) 50%, transparent)' : ok ? 'color-mix(in srgb, var(--mint) 45%, transparent)' : 'color-mix(in srgb, var(--gold) 50%, transparent)', textDecoration: ab ? 'line-through' : undefined }}>
              <b>#{r.id}</b><span className="muted">{r.tx === 'boot' ? 'committed earlier' : `${r.tx} · ${ab ? 'aborted' : ok ? 'committed' : 'uncommitted'}`}</span>
            </motion.div>
          )
        })}
      </AnimatePresence>
      {!rows.length && <div className="empty" style={{ padding: 14 }}>empty</div>}
    </div>
  )

  return (
    <div className="stack">
      <Panel
        kicker="experiment"
        title="Pull the plug and watch the WAL save committed data"
        right={
          <div className="row">
            {IS_LIVE ? <LiveBadge label="Docker SIGKILL live" /> : <Sim>simulated</Sim>}
            <span className={'stpill ' + (up ? 'st-committed' : server === 'down' ? 'st-aborted' : 'st-waiting')}>server {server}</span>
            <button className="ghost" disabled={busy} onClick={() => IS_LIVE ? callLive(() => live.durability.reset()) : setS(init())}>
              <Icon n="restart_alt" />Reset
            </button>
          </div>
        }
      >
        <div className="row" style={{ marginBottom: 12 }}>
          <button disabled={busy || !up || t1Active || t1Committed} onClick={t1Insert}>1 · T1: BEGIN; INSERT 500</button>
          <button disabled={busy || !up || t2Committed} onClick={t2}>2 · T2: INSERT 501; COMMIT</button>
          <button disabled={busy || !up || !t1Active} onClick={t1Commit}>T1: COMMIT</button>
          <button disabled={busy || !up} onClick={checkpoint}><Icon n="save" />CHECKPOINT</button>
          {!syncVal && <button disabled={busy || !up} onClick={walWriter}><Icon n="sync" />WAL writer flush</button>}
          <span className="grow" />
          <button disabled={busy || !up} onClick={crash} style={{ borderColor: 'var(--coral)', color: 'var(--coral)' }}>
            <Icon n="bolt" />3 · Crash (kill -9)
          </button>
          <button className="primary" disabled={busy || server !== 'down'} onClick={restart}>
            <Icon n="power_settings_new" />{busy && server === 'down' ? 'Recovering…' : '4 · Restart & recover'}
          </button>
        </div>
        <div className="row">
          <label className="row muted" style={{ fontSize: 13.5 }}>
            <input
              type="checkbox"
              checked={!syncVal}
              disabled={busy || !up}
              onChange={e => {
                const nextSync = !e.target.checked
                if (IS_LIVE) callLive(() => live.durability.act('set_sync', nextSync))
                else mut(d => { d.sync = nextSync; d.log.push(`SET synchronous_commit = ${d.sync ? 'on' : 'off'}`) })
              }}
            />
            synchronous_commit = off (return before WAL fsync)
          </label>
          <span className="grow" />
          {logs.length > 0 && <span className="faint mono" style={{ fontSize: 12 }}>{logs[logs.length - 1]}</span>}
        </div>
        {err && <div className="errbox" style={{ marginTop: 12 }}><Icon n="error" /><span>{err}</span></div>}
      </Panel>

      <Tabs
        value={tab}
        onChange={setTab}
        items={[
          { id: 'storage', label: 'Memory, WAL & disk files', icon: 'hard_drive' },
          { id: 'logs', label: 'Client query & recovery log', icon: 'terminal', badge: logs.length },
        ]}
      />

      {tab === 'storage' ? (
        <div className="grid3">
          <Panel kicker="memory" title="Shared buffers (RAM)" right={dirty ? <span className="tpill" style={{ color: 'var(--gold)' }}>dirty page</span> : null}>
            {server === 'down' ? <div className="empty"><Icon n="memory" /> Wiped in the crash</div> : rowView(bufferRows)}
          </Panel>
          <Panel kicker="pg_wal" title="Write-ahead log">
            <div className="stack" style={{ gap: 6 }}>
              {walRecs.map((r, idx) => (
                <div key={String(r.lsn) + idx} className="logl" style={{ gridTemplateColumns: '88px minmax(0,1fr) 22px', borderColor: s.redo === r.lsn ? 'var(--lilac)' : undefined, background: s.redo === r.lsn ? 'color-mix(in srgb, var(--violet) 18%, transparent)' : undefined }}>
                  <span className="faint">{fmtLsn(r.lsn)}</span>
                  <span>{r.kind === 'checkpoint' ? <b style={{ color: 'var(--lilac)' }}>CHECKPOINT</b> : r.kind === 'commit' ? <b style={{ color: 'var(--mint)' }}>{r.tx} COMMIT</b> : `${r.tx} INSERT #${r.id}`}</span>
                  <Icon n={r.flushed ? 'hard_drive' : 'memory'} title={r.flushed ? 'on disk' : 'only in memory'} style={{ fontSize: 16, color: r.flushed ? 'var(--mint)' : 'var(--gold)' }} />
                </div>
              ))}
            </div>
            <div className="faint" style={{ fontSize: 12, marginTop: 10 }}>
              <Icon n="hard_drive" style={{ fontSize: 14, color: 'var(--mint)' }} /> fsynced to disk · <Icon n="memory" style={{ fontSize: 14, color: 'var(--gold)' }} /> WAL buffer only
            </div>
          </Panel>
          <Panel kicker="disk" title="Heap data files">
            {rowView(diskRows, true)}
            <div className="faint" style={{ fontSize: 12, marginTop: 10 }}>
              Flushed at checkpoints. After a crash, PostgreSQL replays committed WAL entries from the last checkpoint forward.
            </div>
          </Panel>
        </div>
      ) : (
        <div className="lab2">
          <Panel kicker="client view" title="SELECT id FROM orders">
            {server === 'up' ? (
              <div className="inshort" style={{ marginBottom: 0 }}>
                <div className="kicker" style={{ marginBottom: 4 }}>Visible committed orders</div>
                <div className="mono" style={{ fontSize: 15 }}>{visibleIds.join(', ') || '(0 rows)'}</div>
              </div>
            ) : (
              <div className="errbox"><Icon n="cloud_off" /><span>{liveS?.connError || 'could not connect to server: Connection refused'}</span></div>
            )}
          </Panel>
          <Panel kicker="server log" title="Recovery & event timeline">
            <div className="stack" style={{ gap: 6, maxHeight: 320, overflow: 'auto' }}>
              {logs.map((l, i) => (
                <div key={i} className="mono" style={{ fontSize: 12.5 }}>
                  <span className="faint">{String(i + 1).padStart(2, '0')} </span>{l}
                </div>
              ))}
            </div>
          </Panel>
        </div>
      )}
    </div>
  )
}
