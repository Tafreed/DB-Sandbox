import { useEffect, useReducer, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { IS_LIVE } from '../data/api'
import { API_URL, OfflineError, live } from '../data/live'
import { TxLab } from '../data/mock/txlab'
import { Icon, LiveBadge, Metric, Panel, Sim, Tabs } from '../ui'

interface LiveMvccState {
  message: string
  versions: { ctid: string; xmin: number; xmax: number; data: Record<string, any>; tone: string; label: string }[]
  linePointers: number
  liveCount: number
  deadCount: number
  t1: { active: boolean; xid: string | null }
  t2: { active: boolean; xid: string | null }
  readerView: { id: number; name: string; stock: number }[] | null
}

export function Mvcc() {
  const lab = useRef<TxLab>(null as any)
  const [, bump] = useReducer(x => x + 1, 0)
  const [msg, setMsg] = useState('Press Update to create a new row version.')
  const [tab, setTab] = useState<'page' | 'reader'>('page')
  const [liveState, setLiveState] = useState<LiveMvccState | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  if (!lab.current) { lab.current = new TxLab(); lab.current.onUpdate = bump }

  useEffect(() => {
    if (!IS_LIVE) return
    setBusy(true)
    live.mvcc.state()
      .then(st => { setLiveState(st); setMsg(st.message) })
      .catch((e: any) => setErr(e instanceof OfflineError ? `${e.message} Start the backend at ${API_URL}.` : (e?.message || 'Could not inspect heap page.')))
      .finally(() => setBusy(false))
  }, [])

  const runLive = async (fn: () => Promise<LiveMvccState>) => {
    setBusy(true); setErr(null)
    try {
      const st = await fn()
      setLiveState(st)
      setMsg(st.message)
    } catch (e: any) {
      setErr(e?.message || 'MVCC action failed')
    } finally {
      setBusy(false)
    }
  }

  const L = lab.current
  const mockRows = L.table('products').rows
  const mockAll = mockRows.flatMap(r => r.versions.map(v => ({
    ctid: v.ctid,
    xmin: v.xmin,
    xmax: v.xmax ?? 0,
    data: v.data,
    tone: L.versionState(v).tone,
    label: L.versionState(v).label,
  })))

  const versions = IS_LIVE ? (liveState?.versions ?? []) : mockAll
  const liveCount = IS_LIVE ? (liveState?.liveCount ?? 0) : mockAll.filter(x => x.tone === 'live').length
  const deadCount = IS_LIVE ? (liveState?.deadCount ?? 0) : mockAll.filter(x => x.tone === 'dead' || x.tone === 'aborted').length
  const lpUsed = IS_LIVE ? (liveState?.linePointers ?? versions.length) : mockAll.length
  const t1Active = IS_LIVE ? !!liveState?.t1.active : L.tx.T1.status === 'active'
  const t2Active = IS_LIVE ? !!liveState?.t2.active : L.tx.T2.status === 'active'
  const t1Xid = IS_LIVE ? liveState?.t1.xid : L.tx.T1.xid
  const openSnaps = (t1Active ? 1 : 0) + (t2Active ? 1 : 0)

  const readerView = IS_LIVE
    ? liveState?.readerView ?? null
    : (L.tx.T1.status === 'active' && L.tx.T1.snap
      ? mockRows.map(r => r.versions.find(v => L.visible(v, L.tx.T1.snap!, L.tx.T1.xid))?.data).filter(Boolean)
      : null)

  const actMock = (f: () => string) => { setMsg(f()); bump() }

  return (
    <div className="stack">
      <Panel
        kicker="experiment"
        title="See every physical row version PostgreSQL keeps"
        right={
          <div className="row">
            {IS_LIVE ? <LiveBadge label="pageinspect live" /> : <Sim>engine simulated</Sim>}
            <button
              className="ghost"
              disabled={busy}
              onClick={() => IS_LIVE ? runLive(() => live.mvcc.reset()) : (() => { lab.current = null as any; setMsg('Reset.'); bump() })()}
            >
              <Icon n="restart_alt" />Reset
            </button>
          </div>
        }
      >
        <div className="row" style={{ marginBottom: 12 }}>
          <button
            className="primary"
            disabled={busy}
            onClick={() => IS_LIVE
              ? runLive(() => live.mvcc.act('update'))
              : actMock(() => { const r = L.auto('UPDATE products SET stock = stock - 1 WHERE id = 11'); return r.status === 'ok' ? `xid ${r.xid} wrote a new version of Mouse. The old one got xmax = ${r.xid}.` : r.message })}
          >
            <Icon n="edit" />UPDATE Mouse stock - 1
          </button>
          <button
            disabled={busy}
            onClick={() => IS_LIVE
              ? runLive(() => live.mvcc.act('vacuum'))
              : actMock(() => { const { removed, kept } = L.vacuum('products'); return `VACUUM removed ${removed} dead version${removed === 1 ? '' : 's'}` + (kept ? `, kept ${kept} that an open snapshot can still see.` : '.') })}
          >
            <Icon n="cleaning_services" />VACUUM products
          </button>
          <span className="grow" />
          {!t1Active ? (
            <button
              disabled={busy}
              onClick={() => IS_LIVE
                ? runLive(() => live.mvcc.act('t1_open'))
                : actMock(() => { L.run('T1', 'BEGIN ISOLATION LEVEL REPEATABLE READ'); L.run('T1', 'SELECT stock FROM products WHERE id = 11'); return `T1 opened a repeatable-read snapshot (xid ${L.tx.T1.xid}). Update a few times, then VACUUM.` })}
            >
              <Icon n="visibility" />Open reader snapshot (T1)
            </button>
          ) : (
            <button
              disabled={busy}
              onClick={() => IS_LIVE
                ? runLive(() => live.mvcc.act('t1_close'))
                : actMock(() => { L.run('T1', 'COMMIT'); return 'T1 finished. Its snapshot is gone, so VACUUM can reclaim everything dead now.' })}
            >
              <Icon n="check" />Finish reader T1
            </button>
          )}
          {!t2Active ? (
            <button
              disabled={busy}
              onClick={() => IS_LIVE
                ? runLive(() => live.mvcc.act('t2_open'))
                : actMock(() => { L.run('T2', 'BEGIN'); L.run('T2', 'UPDATE products SET stock = 0 WHERE id = 10'); return `T2 (xid ${L.tx.T2.xid}) changed Keyboard but hasn't committed. Others still see the old version.` })}
            >
              <Icon n="hourglass_top" />Uncommitted update (T2)
            </button>
          ) : (
            <>
              <button disabled={busy} onClick={() => IS_LIVE ? runLive(() => live.mvcc.act('t2_commit')) : actMock(() => { L.run('T2', 'COMMIT'); return 'T2 committed. Its version is now live.' })}><Icon n="check" />Commit T2</button>
              <button disabled={busy} onClick={() => IS_LIVE ? runLive(() => live.mvcc.act('t2_rollback')) : actMock(() => { L.run('T2', 'ROLLBACK'); return 'T2 rolled back. Its version stays on the page as garbage until VACUUM.' })}><Icon n="undo" />Roll back T2</button>
            </>
          )}
        </div>
        <div className="note">{msg}</div>
        {err && <div className="errbox" style={{ marginTop: 10 }}><Icon n="error" /><span>{err}</span></div>}
      </Panel>

      <div className="metrics" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))' }}>
        <Metric label="Live tuples" value={liveCount} icon="check_circle" />
        <Metric keyM label="Dead / aborted tuples" value={deadCount} icon="delete_sweep" />
        <Metric label="Line pointers on page 0" value={lpUsed} icon="view_list" />
        <Metric label="Open snapshots" value={openSnaps} icon="photo_camera" />
      </div>

      <Tabs
        value={tab}
        onChange={setTab}
        items={[
          { id: 'page', label: 'Heap page 0 tuples', icon: 'layers', badge: versions.length },
          { id: 'reader', label: 'Reader snapshot & how MVCC works', icon: 'visibility', badge: readerView ? 'open' : undefined },
        ]}
      />

      {tab === 'page' ? (
        <Panel kicker="heap page 0" title="products: every tuple physically stored on the page" pad>
          <div className="ver faint" style={{ background: 'transparent', border: 0 }}><span>ctid</span><span>xmin</span><span>xmax</span><span>row data</span><span>state</span></div>
          <div className="stack" style={{ gap: 8 }}>
            <AnimatePresence initial={false}>
              {versions.map(v => (
                <motion.div key={v.ctid} layout initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, x: 30 }} className={'ver ' + v.tone}>
                  <span>{v.ctid}</span><span>{v.xmin}</span><span>{v.xmax}</span>
                  <span>{Object.entries(v.data).map(([k, x]) => `${k}=${x}`).join('  ')}</span>
                  <span style={{ color: v.tone === 'live' ? 'var(--mint)' : v.tone === 'pending' ? 'var(--gold)' : 'var(--faint)' }}>{v.label}</span>
                </motion.div>
              ))}
            </AnimatePresence>
          </div>
        </Panel>
      ) : (
        <div className="lab2">
          <Panel kicker={t1Active ? `T1 · snapshot ${t1Xid}` : 'snapshot reader'} title="What long-running reader T1 sees">
            {readerView ? (
              <>
                <div className="inshort" style={{ marginBottom: 10 }}>
                  <div className="mono" style={{ fontSize: 13.5 }}>{readerView.map((d: any) => `${d.name}: stock ${d.stock}`).join('   ·   ')}</div>
                </div>
                <p className="muted" style={{ fontSize: 13.5, marginBottom: 0 }}>
                  T1 took its snapshot before your later updates, so it keeps reading the older tuple versions. That is also why VACUUM refuses to delete those versions until T1 finishes.
                </p>
              </>
            ) : (
              <div className="empty">Click "Open reader snapshot (T1)" above, then update Mouse several times to watch T1 keep reading its frozen snapshot.</div>
            )}
          </Panel>
          <Panel kicker="storage rule" title="Why UPDATE never overwrites in place">
            <p className="muted" style={{ marginTop: 0, fontSize: 14 }}>
              Every tuple carries two transaction ids: <span className="mono">xmin</span> (who created it) and <span className="mono">xmax</span> (who updated or deleted it).
            </p>
            <p className="muted" style={{ marginBottom: 0, fontSize: 14 }}>
              A snapshot sees a tuple when its <span className="mono">xmin</span> committed before the snapshot and its <span className="mono">xmax</span> had not committed yet. Even a rolled-back transaction leaves physical bytes on the 8 KB page until <span className="mono">VACUUM</span> reclaims the slot.
            </p>
          </Panel>
        </div>
      )}
    </div>
  )
}
