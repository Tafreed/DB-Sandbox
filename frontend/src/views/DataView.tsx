import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion, type MotionStyle } from 'framer-motion'
import type { EngineData, NodeData, EdgeData, TableData } from '../types'
import { hlKey, useStore } from '../store'
import { Icon , cssVars, cx } from '../ui'
import css from './DataView.module.scss'
import { TimeChunks } from './TimeChunks'
import { VectorSpace } from './VectorSpace'

type Hl = Record<string, { kind: string; by?: string }>
type Tone = 'sky' | 'mint' | 'gold' | 'coral' | 'lilac'

interface LinkSpec {
  id: string
  fromSel: string
  toSel: string
  tone: Tone
  dashed?: boolean
  label?: string
}

interface DrawnArrow {
  id: string
  d: string
  tone: Tone
  dashed?: boolean
  label?: string
  mx: number
  my: number
}

const TONE_VAR: Record<Tone, string> = {
  sky: 'var(--sky)',
  mint: 'var(--mint)',
  gold: 'var(--gold)',
  coral: 'var(--coral)',
  lilac: 'var(--lilac)',
}

const toneForKind = (kind?: string): Tone =>
  kind === 'write' ? 'mint' : kind === 'update' ? 'gold' : kind === 'delete' || kind === 'lock' ? 'coral' : kind === 'scan' ? 'lilac' : 'sky'

const cls = (hl: Hl, target: string, id: any) => { const h = hl[hlKey(target, id)]; return h ? 'hl-' + h.kind : '' }
const LockBadge = ({ hl, target, id }: { hl: Hl; target: string; id: any }) => {
  const h = hl[hlKey(target, id)]
  return h?.kind === 'lock' ? <span className={css.lockb}><Icon n="lock" />{h.by}</span> : null
}

/** Right-angled connector with small rounded corners: source edge → gutter → target edge. */
function elbowPath(p: [number, number][], r = 6) {
  const [p0, p1, p2, p3] = p
  const dy = p2[1] - p1[1]
  if (Math.abs(dy) < 1) return `M ${p0[0]} ${p0[1]} H ${p3[0]}`
  const rr = Math.max(0, Math.min(r, Math.abs(dy) / 2, Math.abs(p1[0] - p0[0]), Math.abs(p3[0] - p2[0])))
  const sx1 = Math.sign(p1[0] - p0[0]) || 1, sy = Math.sign(dy), sx2 = Math.sign(p3[0] - p2[0]) || 1
  return `M ${p0[0]} ${p0[1]} H ${p1[0] - sx1 * rr} Q ${p1[0]} ${p1[1]} ${p1[0]} ${p1[1] + sy * rr} V ${p2[1] - sy * rr} Q ${p2[0]} ${p2[1]} ${p2[0] + sx2 * rr} ${p2[1]} H ${p3[0]}`
}

/**
 * Plan a connector between two elements. `ca`/`cb` are their cards (table or
 * document box): the vertical leg runs in the gap between the cards, or in a
 * bus just right of them when they share a column.
 */
function planRoute(stage: DOMRect, a: DOMRect, b: DOMRect, ca: DOMRect, cb: DOMRect) {
  const X = (v: number) => v - stage.left
  const ay = a.top + a.height / 2 - stage.top
  const by = b.top + b.height / 2 - stage.top
  // Lines start and end on the card edges, so only the gap between cards carries them.
  if (ca.right <= cb.left + 4) return { key: `r${Math.round(X(ca.right))}`, ay, by, x1: X(ca.right), x2: X(cb.left), gx: (X(ca.right) + X(cb.left)) / 2, dir: 1 }
  if (cb.right <= ca.left + 4) return { key: `l${Math.round(X(cb.right))}`, ay, by, x1: X(ca.left), x2: X(cb.right), gx: (X(cb.right) + X(ca.left)) / 2, dir: -1 }
  return { key: `b${Math.round(Math.max(X(ca.right), X(cb.right)))}`, ay, by, x1: X(ca.right), x2: X(cb.right), gx: Math.max(X(ca.right), X(cb.right)) + 16, dir: 0 }
}

/** True when the element is scrolled out of view inside its table or list. */
function hiddenByScroll(el: HTMLElement) {
  const sc = el.closest('.tscroll') as HTMLElement | null
  if (!sc) return false
  const r = el.getBoundingClientRect(), s = sc.getBoundingClientRect()
  const mid = r.top + r.height / 2
  return mid < s.top + 24 || mid > s.bottom - 4
}

function ArrowOverlay({
  stageRef,
  specs,
  uid,
}: {
  stageRef: React.RefObject<HTMLDivElement>
  specs: LinkSpec[]
  uid: string
}) {
  const [arrows, setArrows] = useState<DrawnArrow[]>([])

  const measure = useCallback(() => {
    const stageEl = stageRef.current
    if (!stageEl || !specs.length) {
      setArrows(prev => (prev.length ? [] : prev))
      return
    }
    const stageBox = stageEl.getBoundingClientRect()
    const card = (el: HTMLElement) => ((el.closest('.tcard') as HTMLElement | null) ?? el).getBoundingClientRect()
    const planned: { sp: LinkSpec; r: ReturnType<typeof planRoute> }[] = []
    for (const sp of specs) {
      const fromEl = stageEl.querySelector(sp.fromSel) as HTMLElement | null
      const toEl = stageEl.querySelector(sp.toSel) as HTMLElement | null
      if (!fromEl || !toEl || hiddenByScroll(fromEl) || hiddenByScroll(toEl)) continue
      const a = fromEl.getBoundingClientRect(), b = toEl.getBoundingClientRect()
      if (!a.width || !b.width) continue
      planned.push({ sp, r: planRoute(stageBox, a, b, card(fromEl), card(toEl)) })
    }
    // Give every connector sharing a gutter its own lane, ordered by height so lines don't cross.
    const groups = new Map<string, typeof planned>()
    planned.forEach(p => groups.set(p.r.key, [...(groups.get(p.r.key) ?? []), p]))
    const next: DrawnArrow[] = []
    for (const list of groups.values()) {
      list.sort((u, v) => Math.min(u.r.ay, u.r.by) - Math.min(v.r.ay, v.r.by))
      list.forEach(({ sp, r }, i) => {
        const gap = r.dir === 0 ? 7 : 6
        const gx = r.dir === 0 ? r.gx + i * gap : r.gx + (i - (list.length - 1) / 2) * gap
        next.push({ id: sp.id, d: elbowPath([[r.x1, r.ay], [gx, r.ay], [gx, r.by], [r.x2, r.by]]), tone: sp.tone, dashed: sp.dashed, label: sp.label, mx: gx, my: (r.ay + r.by) / 2 })
      })
    }
    setArrows(next)
  }, [stageRef, specs])

  useLayoutEffect(() => {
    measure()
    const t = setTimeout(measure, 80)
    return () => clearTimeout(t)
  }, [measure])

  useEffect(() => {
    const stageEl = stageRef.current
    if (!stageEl || !specs.length) return
    const ro = new ResizeObserver(() => measure())
    ro.observe(stageEl)
    const scrollers = Array.from(stageEl.querySelectorAll('.tscroll'))
    scrollers.forEach(el => el.addEventListener('scroll', measure, { passive: true }))
    window.addEventListener('resize', measure)
    return () => {
      ro.disconnect()
      scrollers.forEach(el => el.removeEventListener('scroll', measure))
      window.removeEventListener('resize', measure)
    }
  }, [stageRef, specs, measure])

  if (!arrows.length) return null

  return (
    <svg className={css.linkOverlay} aria-hidden="true">
      <defs>
        {(Object.keys(TONE_VAR) as Tone[]).map(tone => (
          <marker
            key={tone}
            id={`arr-${uid}-${tone}`}
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="5.5"
            markerHeight="5.5"
            orient="auto"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" fill={TONE_VAR[tone]} />
          </marker>
        ))}
        {(Object.keys(TONE_VAR) as Tone[]).map(tone => (
          <marker key={'d' + tone} id={`dot-${uid}-${tone}`} viewBox="0 0 10 10" refX="5" refY="5" markerWidth="5" markerHeight="5">
            <circle cx="5" cy="5" r="4" fill={TONE_VAR[tone]} />
          </marker>
        ))}
      </defs>
      {arrows.map(a => {
        const stroke = TONE_VAR[a.tone]
        return (
          <path
            key={a.id}
            d={a.d}
            fill="none"
            stroke={stroke}
            strokeWidth={1.5}
            strokeLinejoin="round"
            strokeDasharray={a.dashed ? '4 3' : undefined}
            markerStart={`url(#dot-${uid}-${a.tone})`}
            markerEnd={`url(#arr-${uid}-${a.tone})`}
          />
        )
      })}
    </svg>
  )
}

/** Put each table that has foreign keys between the tables it references, so every link crosses one gap. */
function orderForLinks(tables: TableData[]): TableData[] {
  const byName = new Map(tables.map(t => [t.name, t]))
  const hub = [...tables].sort((a, b) => b.columns.filter(c => c.fk).length - a.columns.filter(c => c.fk).length)[0]
  const refs = [...new Set(hub?.columns.filter(c => c.fk).map(c => c.fk!.split('.')[0]) ?? [])].filter(n => byName.has(n) && n !== hub.name)
  if (!hub || refs.length === 0) return tables
  const left = refs.slice(0, Math.ceil(refs.length / 2)), right = refs.slice(Math.ceil(refs.length / 2))
  const placed = new Set([...left, hub.name, ...right])
  return [...left.map(n => byName.get(n)!), hub, ...right.map(n => byName.get(n)!), ...tables.filter(t => !placed.has(t.name))]
}

export function DataView({ data, hlOverride, compact }: { data: EngineData | undefined; hlOverride?: Hl; compact?: boolean }) {
  const storeHl = useStore(s => s.hl)
  const steps = useStore(s => s.steps)
  const hl = hlOverride ?? storeHl
  if (!data) return <div className="empty">No data</div>
  if (data.kind === 'tables') {
    const tables = <Tables tables={data.tables} hl={hl} compact={compact} steps={hlOverride ? [] : steps} />
    if (!data.viz || compact) return tables
    return (
      <div className={css.vizStack}>
        {data.viz.kind === 'chunks' ? <TimeChunks viz={data.viz} /> : <VectorSpace viz={data.viz} />}
        {tables}
      </div>
    )
  }
  if (data.kind === 'docs') return <Docs data={data} hl={hl} steps={hlOverride ? [] : steps} />
  if (data.kind === 'kv') return <Kv data={data} hl={hl} />
  return <Graph nodes={data.nodes} edges={data.edges} hl={hl} />
}

export function Tables({
  tables,
  hl,
  compact,
  defaultSingle,
  steps = [],
}: {
  tables: TableData[]
  hl: Hl
  compact?: boolean
  defaultSingle?: boolean
  steps?: { label: string; state: string }[]
}) {
  const [pick, setPick] = useState<string>(() => (defaultSingle && tables[0] ? tables[0].name : '__all__'))
  const stageRef = useRef<HTMLDivElement>(null)

  const touchedTables = useMemo(() => {
    const s = new Set<string>()
    for (const k of Object.keys(hl)) {
      const idx = k.indexOf('|')
      if (idx > 0) s.add(k.slice(0, idx))
    }
    return s
  }, [hl])

  if (!tables.length) return <div className="empty">No tables yet. Try <span className="mono">CREATE TABLE notes (id serial PRIMARY KEY, body text);</span></div>

  // When a multi-table query (JOIN or FK check) highlights rows in 2+ tables, show all tables so cross-table arrows connect visibly
  const multiTableActive = !defaultSingle && touchedTables.size > 1
  const validPick = multiTableActive
    ? '__all__'
    : (pick === '__all__' || tables.some(t => t.name === pick) ? pick : (defaultSingle ? tables[0].name : '__all__'))
  const shown = validPick === '__all__' ? orderForLinks(tables) : tables.filter(t => t.name === validPick)

  const countTouches = (tName: string) => {
    const pfx = tName + '|'
    let n = 0
    for (const k of Object.keys(hl)) if (k.startsWith(pfx)) n++
    return n
  }

  // Build FK join/reference arrows + Index Scan jump arrows
  const linkSpecs = useMemo<LinkSpec[]>(() => {
    const specs: LinkSpec[] = []
    const shownSet = new Set(shown.map(t => t.name))

    // 1. Foreign-key / Join arrows between touched rows
    for (const t of shown) {
      const pk = t.columns.find(c => c.pk)?.name ?? t.columns[0]?.name
      const fkCols = t.columns.filter(c => c.fk)
      if (!fkCols.length) continue
      for (const r of t.rows) {
        const rowId = r[pk]
        const srcHl = hl[hlKey(t.name, rowId)]
        if (!srcHl) continue
        for (const c of fkCols) {
          const [refTbl] = c.fk!.split('.')
          if (!shownSet.has(refTbl)) continue
          const refVal = r[c.name]
          if (refVal === null || refVal === undefined) continue
          const dstHl = hl[hlKey(refTbl, refVal)]
          if (!dstHl) continue
          // Avoid drawing a wall of arrows if both sides were purely full-table scanned without matching
          if (srcHl.kind === 'scan' && dstHl.kind === 'scan') continue
          const tone = srcHl.kind !== 'scan' ? toneForKind(srcHl.kind) : toneForKind(dstHl.kind)
          specs.push({
            id: `fk-${t.name}-${rowId}-${c.name}-${refTbl}-${refVal}`,
            fromSel: `[data-row="${CSS.escape(`${t.name}|${rowId}`)}"]`,
            toSel: `[data-row="${CSS.escape(`${refTbl}|${refVal}`)}"]`,
            tone,
          })
          if (specs.length >= 16) break
        }
        if (specs.length >= 16) break
      }
    }

    return specs
  }, [shown, hl, steps])

  return (
    <div className={css.view}>
      {tables.length > 1 && (
        <div className={cx('row', css.picks)}>
          {tables.map(t => {
            const hits = countTouches(t.name)
            return (
              <button
                key={t.name}
                type="button"
                className={cx('chip', validPick === t.name && 'on')}
                onClick={() => setPick(t.name)}
              >
                <span className="mono">{t.name}</span>
                <span className={cx('faint mono', css.count)}>{t.rows.length}</span>
                {hits > 0 && <span className="dot mint" title={`${hits} rows highlighted`} />}
              </button>
            )
          })}
          <button
            type="button"
            className={cx('chip', validPick === '__all__' && 'on')}
            onClick={() => setPick('__all__')}
          >
            All ({tables.length})
          </button>
        </div>
      )}
      <div className={css.linkStage} ref={stageRef}>
        <ArrowOverlay stageRef={stageRef} specs={linkSpecs} uid="tbl" />
        <div className={compact ? cx(css.grid, shown.length === 1 && css.single) : css.flow}>
          {shown.map(t => {
            const pk = t.columns.find(c => c.pk)?.name ?? t.columns[0]?.name
            const pkIdx = t.indexes.find(i => i.column === pk)?.name ?? `${t.name}_pkey`
            return (
              <div className={css.card} key={t.name}>
                <div className={css.th}>
                  <Icon n="table" tone="mint" />
                  <b>{t.name}</b>
                  <span className={cx('faint mono', css.countLg)}>{t.rows.length} rows</span>
                  <span className="grow" />
                  {!compact && t.indexes.filter(i => !i.name.endsWith('_pkey')).map(i => (
                    <span key={i.name} data-idx={`${t.name}|${i.name}`} className="tpill mono" title="B-tree index">{i.name}</span>
                  ))}
                </div>
                <div className={cx(css.scroll, compact && css.scrollCompact)}>
                  <table className="grid">
                    <thead>
                      <tr>{t.columns.map(c => (
                        <th
                          key={c.name}
                          data-idx={c.pk ? `${t.name}|${pkIdx}` : undefined}
                          title={`${c.type}${c.fk ? ' → ' + c.fk : ''}`}
                        >
                          {c.name}{c.pk && <span className={css.colkey}>PK</span>}{c.fk && <span className={css.colfk}>FK→</span>}{c.indexed && !c.pk && <span className={css.colix}>IX</span>}
                        </th>
                      ))}</tr>
                    </thead>
                    <tbody>
                      <AnimatePresence initial={false}>
                        {t.rows.slice(0, 200).map(r => (
                          <motion.tr
                            key={String(r[pk])}
                            data-row={`${t.name}|${r[pk]}`}
                            className={cls(hl, t.name, r[pk])}
                            layout="position"
                            initial={{ opacity: 0, x: -12 }}
                            animate={{ opacity: 1, x: 0 }}
                            exit={{ opacity: 0, x: 16, transition: { duration: .35 } }}
                          >
                            {t.columns.map((c, i) => (
                              <td key={c.name} data-cell={`${t.name}|${r[pk]}|${c.name}`}>
                                {i === 0 && <LockBadge hl={hl} target={t.name} id={r[pk]} />}
                                {fmt(r[c.name])}
                              </td>
                            ))}
                          </motion.tr>
                        ))}
                      </AnimatePresence>
                    </tbody>
                  </table>
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

const fmt = (v: any) => (v === null || v === undefined ? <span className="faint">null</span> : typeof v === 'boolean' ? String(v) : String(v))

function Json({ v, depth = 0 }: { v: any; depth?: number }): any {
  const pad = '  '.repeat(depth + 1), end = '  '.repeat(depth)
  if (Array.isArray(v)) {
    if (!v.length) return '[]'
    if (v.every(x => typeof x !== 'object')) return <>[{v.map((x, i) => <span key={i}>{i ? ', ' : ''}<Json v={x} /></span>)}]</>
    const small = (x: any) => x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).length <= 3 && Object.values(x).every(y => typeof y !== 'object')
    if (v.every(small)) return <>[{v.map((x, i) => <span key={i}>{i ? ', ' : ''}<Json v={x} depth={depth + 1} /></span>)}]</>
    return <>[{'\n'}{v.map((x, i) => <span key={i}>{pad}<Json v={x} depth={depth + 1} />{i < v.length - 1 ? ',' : ''}{'\n'}</span>)}{end}]</>
  }
  if (v && typeof v === 'object') {
    const ks = Object.keys(v)
    if (ks.length <= 3 && depth > 0 && ks.every(k => typeof v[k] !== 'object')) return <>{'{ '}{ks.map((k, i) => <span key={k}>{i ? ', ' : ''}<span className={css.jK}>{k}</span>: <Json v={v[k]} /></span>)}{' }'}</>
    return <>{'{'}{'\n'}{ks.map((k, i) => <span key={k}>{pad}<span className={css.jK}>{k}</span>: <Json v={v[k]} depth={depth + 1} />{i < ks.length - 1 ? ',' : ''}{'\n'}</span>)}{end}{'}'}</>
  }
  if (typeof v === 'string') return <span className={css.jS}>"{v}"</span>
  if (typeof v === 'number') return <span className={css.jN}>{v}</span>
  return <span className={css.jB}>{String(v)}</span>
}

function Docs({
  data,
  hl,
  steps = [],
}: {
  data: Extract<EngineData, { kind: 'docs' }>
  hl: Hl
  steps?: { label: string; state: string }[]
}) {
  const [pick, setPick] = useState<string>('__all__')
  const stageRef = useRef<HTMLDivElement>(null)
  if (!data.collections.length) return <div className="empty">No collections yet. Insert a document to create one.</div>
  const validPick = pick === '__all__' || data.collections.some(c => c.name === pick) ? pick : '__all__'
  const shown = validPick === '__all__'
    ? [...data.collections].sort((a, b) => (a.name === 'orders' ? -1 : b.name === 'orders' ? 1 : a.name === 'products' ? -1 : b.name === 'products' ? 1 : 0))
    : data.collections.filter(c => c.name === validPick)

  const linkSpecs = useMemo<LinkSpec[]>(() => {
    const specs: LinkSpec[] = []
    // MongoDB has no foreign keys. Orders reference products by value (items[].sku -> products.sku):
    // the app follows that reference, the database doesn't enforce it, so the connector is dashed.
    const ordersColl = shown.find(c => c.name === 'orders')
    const prodsColl = shown.find(c => c.name === 'products')
    if (ordersColl && prodsColl) {
      const bySku = new Map<string, any>(prodsColl.docs.filter(p => p.sku).map(p => [String(p.sku), p]))
      for (const ord of ordersColl.docs) {
        const oh = hl[hlKey('orders', ord._id)]
        if (!oh || oh.kind === 'scan' || !Array.isArray(ord.items)) continue
        for (const it of ord.items) {
          const prod = it?.sku ? bySku.get(String(it.sku)) : null
          if (!prod) continue
          specs.push({ id: `m-sku-${ord._id}-${prod._id}`, fromSel: `[data-doc="${CSS.escape(`orders|${ord._id}`)}"]`, toSel: `[data-doc="${CSS.escape(`products|${prod._id}`)}"]`, tone: toneForKind(oh.kind), dashed: true })
          if (specs.length >= 12) break
        }
        if (specs.length >= 12) break
      }
    }
    return specs
  }, [shown, hl, steps])

  return (
    <div className={css.view}>
      {data.collections.length > 1 && (
        <div className={cx('row', css.picks)}>
          {data.collections.map(c => (
            <button key={c.name} type="button" className={cx('chip', validPick === c.name && 'on')} onClick={() => setPick(c.name)}>
              <span className="mono">{c.name}</span>
              <span className={cx('faint mono', css.count)}>{c.docs.length}</span>
            </button>
          ))}
          <button type="button" className={cx('chip', validPick === '__all__' && 'on')} onClick={() => setPick('__all__')}>
            All ({data.collections.length})
          </button>
        </div>
      )}
      <div className={css.linkStage} ref={stageRef}>
        <ArrowOverlay stageRef={stageRef} specs={linkSpecs} uid="doc" />
        <div className={shown.length > 1 ? css.flow : css.docsStack}>
          {shown.map(c => (
            <div key={c.name} className={shown.length > 1 ? cx(css.card, css.docCol) : undefined}>
              <div className={shown.length > 1 ? css.th : cx('row', css.docsHead)}>
                <Icon n="description" tone="sky" /><b className="mono">{c.name}</b>
                <span className={cx('faint mono', css.countLg)}>{c.docs.length} documents</span>
                <span className="grow" />
                {c.indexes.map(i => <span key={i} data-doc-idx={`${c.name}|${i}_1`} className="tpill mono">{i}_1</span>)}
              </div>
              <div className={shown.length > 1 ? cx(css.scroll, css.docList) : css.dgrid}>
                <AnimatePresence initial={false}>
                  {c.docs.map(d => (
                    <motion.pre
                      key={d._id}
                      data-doc={`${c.name}|${d._id}`}
                      className={cx(css.doc, cls(hl, c.name, d._id))}
                      layout="position"
                      initial={{ opacity: 0, scale: .96 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0, scale: .9 }}
                    >
                      <LockBadge hl={hl} target={c.name} id={d._id} />
                      <Json v={d} />
                    </motion.pre>
                  ))}
                </AnimatePresence>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function Kv({ data, hl }: { data: Extract<EngineData, { kind: 'kv' }>; hl: Hl }) {
  const stageRef = useRef<HTMLDivElement>(null)
  // Redis doesn't link keys. Apps do it by storing another key's name as a value
  // (a "manual reference", e.g. session:ana -> user -> user:1). Draw those, dashed, for touched keys.
  const linkSpecs = useMemo<LinkSpec[]>(() => {
    const names = new Set(data.keys.map(k => k.key))
    const specs: LinkSpec[] = []
    for (const k of data.keys) {
      const h = hl[hlKey('kv', k.key)]
      if (!h || h.kind === 'scan') continue
      const vals: string[] = k.type === 'hash' ? Object.values(k.value).map(String) : k.type === 'zset' ? Object.keys(k.value) : Array.isArray(k.value) ? k.value.map(String) : [String(k.value)]
      for (const v of new Set(vals)) {
        if (v === k.key || !names.has(v)) continue
        specs.push({ id: `kv-ref-${k.key}-${v}`, fromSel: `[data-kv="${CSS.escape(k.key)}"]`, toSel: `[data-kv="${CSS.escape(v)}"]`, tone: toneForKind(h.kind), dashed: true })
      }
    }
    return specs.slice(0, 10)
  }, [data.keys, hl])

  if (!data.keys.length) return <div className="empty">The keyspace is empty. Try <span className="mono">SET greeting hello</span></div>
  const show = (k: any) => k.type === 'hash' ? Object.entries(k.value).map(([a, b]) => `${a}=${b}`).join('  ') : k.type === 'zset' ? Object.entries(k.value).sort((a: any, b: any) => b[1] - a[1]).map(([a, b]) => `${a}:${b}`).join('  ') : Array.isArray(k.value) ? `[${k.value.join(', ')}]` : String(k.value)
  return (
    <div className={css.linkStage} ref={stageRef}>
      <ArrowOverlay stageRef={stageRef} specs={linkSpecs} uid="kv" />
      <div className={cx(css.card, css.kvCard)}>
        <div className={css.scroll}>
          <table className="grid">
            <thead><tr><th>key</th><th>type</th><th>value</th><th>ttl</th></tr></thead>
            <tbody>
              <AnimatePresence initial={false}>
                {data.keys.map(k => {
                  const h = hl[hlKey('kv', k.key)]
                  return (
                    <motion.tr
                      key={k.key}
                      data-kv={k.key}
                      className={cls(hl, 'kv', k.key)}
                      layout="position"
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      exit={{ opacity: 0 }}
                    >
                      <td>
                        {h && (
                          <span className={css.kvPtr} style={cssVars({ '--c': TONE_VAR[toneForKind(h.kind)] })} title={h.kind}>
                            <Icon n="east" size={15} />
                          </span>
                        )}
                        {k.key}
                      </td>
                      <td><span className="tpill">{k.type}</span></td>
                      <td className={css.wrapCell}>{show(k)}</td>
                      <td className={k.ttl != null ? '' : 'faint'}>{k.ttl != null ? k.ttl + ' s' : 'none'}</td>
                    </motion.tr>
                  )
                })}
              </AnimatePresence>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}

function Graph({ nodes, edges, hl }: { nodes: NodeData[]; edges: EdgeData[]; hl: Hl }) {
  if (!nodes.length) return <div className="empty">The graph is empty. Try <span className="mono">CREATE (n:Person {'{'}name: "Ana"{'}'})</span></div>
  const pos = Object.fromEntries(nodes.map(n => [n.id, n]))
  const W = 680, H = 390
  const color = (k?: string) => k === 'read' ? 'var(--sky)' : k === 'write' ? 'var(--mint)' : k === 'update' ? 'var(--gold)' : k === 'lock' || k === 'delete' ? 'var(--coral)' : k === 'scan' ? 'var(--lilac)' : undefined
  const markerKey = (k?: string) => k === 'read' ? 'sky' : k === 'write' ? 'mint' : k === 'update' ? 'gold' : k === 'lock' || k === 'delete' ? 'coral' : k === 'scan' ? 'lilac' : 'faint'

  return (
    <div className={css.graph}>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Graph of nodes and relationships">
        <defs>
          <marker id="garr-faint" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,1 L10,5 L0,9 z" fill="var(--faint)" /></marker>
          {(Object.keys(TONE_VAR) as Tone[]).map(t => (
            <marker key={t} id={`garr-${t}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7.5" markerHeight="7.5" orient="auto-start-reverse">
              <path d="M0,1 L10,5 L0,9 z" fill={TONE_VAR[t]} />
            </marker>
          ))}
        </defs>
        {edges.map(e => {
          const a = pos[e.from], b = pos[e.to]
          if (!a || !b) return null
          const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1
          const ra = a.label === 'Person' ? 27 : 23, rb = b.label === 'Person' ? 28 : 38
          const x1 = a.x + dx / len * ra, y1 = a.y + dy / len * ra, x2 = b.x - dx / len * rb, y2 = b.y - dy / len * rb
          const eh = hl[hlKey('edge', e.id)]
          const bothEndpointsTouched = !eh && hl[hlKey('node', e.from)] && hl[hlKey('node', e.to)] && hl[hlKey('node', e.from)].kind !== 'scan' && hl[hlKey('node', e.to)].kind !== 'scan'
          const effKind = eh?.kind ?? (bothEndpointsTouched ? hl[hlKey('node', e.to)].kind : undefined)
          const c = color(effKind)
          const mk = markerKey(effKind)
          return (
            <g className={css.gedge} key={e.id}>
              {c && (
                <line
                  x1={x1}
                  y1={y1}
                  x2={x2}
                  y2={y2}
                  stroke={c}
                  strokeOpacity={0.25}
                  strokeWidth={5}
                />
              )}
              <motion.line
                x1={x1}
                y1={y1}
                x2={x2}
                y2={y2}
                stroke={c ?? 'var(--line2)'}
                strokeWidth={c ? 2.4 : 1.35}
                className={c ? css.animFlow : undefined}
                markerEnd={`url(#garr-${mk})`}
                markerStart={e.type === 'FRIEND' ? `url(#garr-${mk})` : undefined}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ duration: .35 }}
              />
              <text x={(x1 + x2) / 2} y={(y1 + y2) / 2 - 6} textAnchor="middle" className={c ? css.hot : undefined} style={c ? cssVars({ '--c': c }) : undefined}>{e.type}</text>
            </g>
          )
        })}
        {nodes.map(n => {
          const h = hl[hlKey('node', n.id)]
          const c = color(h?.kind)
          const person = n.label === 'Person'
          const base = person ? 'var(--lilac)' : 'var(--mint)'
          return (
            <motion.g className={css.gnode} key={n.id} initial={{ opacity: 0, scale: .6 }} animate={{ opacity: 1, scale: 1 }} style={cssVars({ '--o': `${n.x}px ${n.y}px` }) as MotionStyle}>
              {person
                ? <circle cx={n.x} cy={n.y} r={26} fill={c ? `color-mix(in srgb, ${c} 30%, var(--panel))` : 'var(--panel2)'} stroke={c ?? base} strokeWidth={c ? 2.5 : 1.4} />
                : <rect x={n.x - 46} y={n.y - 17} width={92} height={34} rx={9} fill={c ? `color-mix(in srgb, ${c} 30%, var(--panel))` : 'var(--panel2)'} stroke={c ?? base} strokeWidth={c ? 2.5 : 1.4} />}
              <text x={n.x} y={n.y} textAnchor="middle" dominantBaseline="central">{String(n.props.name ?? n.id)}</text>
              {h?.kind === 'lock' && <text x={n.x} y={n.y + (person ? 40 : 30)} textAnchor="middle" className={css.lockedLabel}>locked</text>}
            </motion.g>
          )
        })}
      </svg>
      <div className={cx('legend', css.graphLegend)}>
        <span><i className={css.swPerson} />:Person</span>
        <span><i className={css.swProduct} />:Product</span>
      </div>
    </div>
  )
}
