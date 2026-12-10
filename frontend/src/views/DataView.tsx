import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import type { EngineData, NodeData, EdgeData, TableData } from '../types'
import { hlKey, useStore } from '../store'
import { Icon } from '../ui'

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
  return h?.kind === 'lock' ? <span className="lockb"><Icon n="lock" />{h.by}</span> : null
}

function buildCurve(stage: DOMRect, a: DOMRect, b: DOMRect): { d: string; mx: number; my: number } | null {
  if (a.width === 0 || a.height === 0 || b.width === 0 || b.height === 0) return null
  const ay = a.top + a.height / 2 - stage.top
  const by = b.top + b.height / 2 - stage.top

  // Horizontal link when elements sit in different columns
  if (a.right <= b.left + 16) {
    const x1 = a.right - stage.left - 2
    const x2 = b.left - stage.left - 3
    const span = Math.max(36, (x2 - x1) * 0.48)
    const d = `M ${x1} ${ay} C ${x1 + span} ${ay}, ${x2 - span} ${by}, ${x2} ${by}`
    return { d, mx: (x1 + x2) / 2, my: (ay + by) / 2 - 6 }
  }
  if (b.right <= a.left + 16) {
    const x1 = a.left - stage.left + 2
    const x2 = b.right - stage.left + 3
    const span = Math.max(36, (x1 - x2) * 0.48)
    const d = `M ${x1} ${ay} C ${x1 - span} ${ay}, ${x2 + span} ${by}, ${x2} ${by}`
    return { d, mx: (x1 + x2) / 2, my: (ay + by) / 2 - 6 }
  }

  // Same-column / vertical arc along the right edge (e.g. index badge → row, or stacked tables/keys)
  const x1 = a.right - stage.left - 6
  const x2 = b.right - stage.left - 4
  const bow = Math.max(x1, x2) + 26 + Math.min(28, Math.abs(by - ay) * 0.14)
  const d = `M ${x1} ${ay} C ${bow} ${ay}, ${bow} ${by}, ${x2} ${by}`
  return { d, mx: bow - 4, my: (ay + by) / 2 }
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
    const next: DrawnArrow[] = []
    for (const sp of specs) {
      const fromEl = stageEl.querySelector(sp.fromSel) as HTMLElement | null
      const toEl = stageEl.querySelector(sp.toSel) as HTMLElement | null
      if (!fromEl || !toEl) continue
      const curve = buildCurve(stageBox, fromEl.getBoundingClientRect(), toEl.getBoundingClientRect())
      if (!curve) continue
      next.push({
        id: sp.id,
        d: curve.d,
        tone: sp.tone,
        dashed: sp.dashed,
        label: sp.label,
        mx: curve.mx,
        my: curve.my,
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
    <svg className="link-overlay" aria-hidden="true">
      <defs>
        {(Object.keys(TONE_VAR) as Tone[]).map(tone => (
          <marker
            key={tone}
            id={`arr-${uid}-${tone}`}
            viewBox="0 0 10 10"
            refX="8.5"
            refY="5"
            markerWidth="6.5"
            markerHeight="6.5"
            orient="auto"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" fill={TONE_VAR[tone]} />
          </marker>
        ))}
      </defs>
      {arrows.map(a => {
        const stroke = TONE_VAR[a.tone]
        return (
          <g key={a.id}>
            <path
              d={a.d}
              fill="none"
              stroke={stroke}
              strokeOpacity={0.26}
              strokeWidth={3.5}
            />
            <path
              d={a.d}
              fill="none"
              stroke={stroke}
              strokeWidth={1.9}
              className="link-flow"
              markerEnd={`url(#arr-${uid}-${a.tone})`}
            />
          </g>
        )
      })}
    </svg>
  )
}

export function DataView({ data, hlOverride, compact }: { data: EngineData | undefined; hlOverride?: Hl; compact?: boolean }) {
  const storeHl = useStore(s => s.hl)
  const steps = useStore(s => s.steps)
  const hl = hlOverride ?? storeHl
  if (!data) return <div className="empty">No data</div>
  if (data.kind === 'tables') return <Tables tables={data.tables} hl={hl} compact={compact} steps={hlOverride ? [] : steps} />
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
  const shown = validPick === '__all__' ? tables : tables.filter(t => t.name === validPick)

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
            fromSel: `[data-cell="${CSS.escape(`${t.name}|${rowId}|${c.name}`)}"]`,
            toSel: `[data-row="${CSS.escape(`${refTbl}|${refVal}`)}"]`,
            tone,
          })
          if (specs.length >= 16) break
        }
        if (specs.length >= 16) break
      }
    }

    // 2. Index Scan → matched row jump arrows
    for (const st of steps) {
      const m = st.label.match(/^Index (?:Only )?Scan using (\S+) on (\w+)/)
      if (!m) continue
      const [, idxName, tblName] = m
      const tbl = shown.find(x => x.name === tblName)
      if (!tbl) continue
      const pk = tbl.columns.find(c => c.pk)?.name ?? tbl.columns[0]?.name
      let added = 0
      for (const r of tbl.rows) {
        const rowId = r[pk]
        const h = hl[hlKey(tblName, rowId)]
        if (!h || h.kind === 'scan') continue
        specs.push({
          id: `idx-${tblName}-${idxName}-${rowId}`,
          fromSel: `[data-idx="${CSS.escape(`${tblName}|${idxName}`)}"]`,
          toSel: `[data-row="${CSS.escape(`${tblName}|${rowId}`)}"]`,
          tone: 'lilac',
          dashed: true,
        })
        if (++added >= 5) break
      }
    }
    return specs
  }, [shown, hl, steps])

  return (
    <div className="stack" style={{ gap: 14 }}>
      {tables.length > 1 && (
        <div className="row" style={{ gap: 6 }}>
          {tables.map(t => {
            const hits = countTouches(t.name)
            return (
              <button
                key={t.name}
                type="button"
                className={'chip' + (validPick === t.name ? ' on' : '')}
                onClick={() => setPick(t.name)}
              >
                <span className="mono">{t.name}</span>
                <span className="faint mono" style={{ fontSize: 11 }}>{t.rows.length}</span>
                {hits > 0 && <span className="dot" style={{ background: 'var(--mint)' }} title={`${hits} rows highlighted`} />}
              </button>
            )
          })}
          <button
            type="button"
            className={'chip' + (validPick === '__all__' ? ' on' : '')}
            onClick={() => setPick('__all__')}
          >
            All ({tables.length})
          </button>
        </div>
      )}
      <div className="link-stage" ref={stageRef}>
        <ArrowOverlay stageRef={stageRef} specs={linkSpecs} uid="tbl" />
        <div className="tgrid" style={shown.length === 1 ? { gridTemplateColumns: 'minmax(0, 1fr)' } : undefined}>
          {shown.map(t => {
            const pk = t.columns.find(c => c.pk)?.name ?? t.columns[0]?.name
            const pkIdx = t.indexes.find(i => i.column === pk)?.name ?? `${t.name}_pkey`
            return (
              <div className="tcard" key={t.name}>
                <div className="th">
                  <Icon n="table" style={{ color: 'var(--mint)' }} />
                  <b>{t.name}</b>
                  <span className="faint mono" style={{ fontSize: 11.5 }}>{t.rows.length} rows</span>
                  <span className="grow" />
                  {!compact && t.indexes.filter(i => !i.name.endsWith('_pkey')).map(i => (
                    <span key={i.name} data-idx={`${t.name}|${i.name}`} className="tpill mono" title="B-tree index">{i.name}</span>
                  ))}
                </div>
                <div className="tscroll" style={compact ? { maxHeight: 240 } : undefined}>
                  <table className="grid">
                    <thead>
                      <tr>{t.columns.map(c => (
                        <th
                          key={c.name}
                          data-idx={c.pk ? `${t.name}|${pkIdx}` : undefined}
                          title={`${c.type}${c.fk ? ' → ' + c.fk : ''}`}
                        >
                          {c.name}{c.pk && <span className="colkey">PK</span>}{c.fk && <span className="colfk">FK→</span>}{c.indexed && !c.pk && <span className="colix">IX</span>}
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
    return <>[{'\n'}{v.map((x, i) => <span key={i}>{pad}<Json v={x} depth={depth + 1} />{i < v.length - 1 ? ',' : ''}{'\n'}</span>)}{end}]</>
  }
  if (v && typeof v === 'object') {
    const ks = Object.keys(v)
    if (ks.length <= 3 && depth > 0 && ks.every(k => typeof v[k] !== 'object')) return <>{'{ '}{ks.map((k, i) => <span key={k}>{i ? ', ' : ''}<span className="j-k">{k}</span>: <Json v={v[k]} /></span>)}{' }'}</>
    return <>{'{'}{'\n'}{ks.map((k, i) => <span key={k}>{pad}<span className="j-k">{k}</span>: <Json v={v[k]} depth={depth + 1} />{i < ks.length - 1 ? ',' : ''}{'\n'}</span>)}{end}{'}'}</>
  }
  if (typeof v === 'string') return <span className="j-s">"{v}"</span>
  if (typeof v === 'number') return <span className="j-n">{v}</span>
  return <span className="j-b">{String(v)}</span>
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
  const shown = validPick === '__all__' ? data.collections : data.collections.filter(c => c.name === validPick)

  const linkSpecs = useMemo<LinkSpec[]>(() => {
    const specs: LinkSpec[] = []
    // 1. IXSCAN index pill → matched documents
    for (const st of steps) {
      const m = st.label.match(/^IXSCAN (\S+)/)
      if (!m) continue
      const idxName = m[1]
      for (const c of shown) {
        if (!c.indexes.some(ix => `${ix}_1` === idxName || ix === idxName)) continue
        let count = 0
        for (const d of c.docs) {
          const h = hl[hlKey(c.name, d._id)]
          if (!h || h.kind === 'scan') continue
          specs.push({
            id: `m-ix-${c.name}-${idxName}-${d._id}`,
            fromSel: `[data-doc-idx="${CSS.escape(`${c.name}|${idxName}`)}"]`,
            toSel: `[data-doc="${CSS.escape(`${c.name}|${d._id}`)}"]`,
            tone: 'lilac',
            dashed: true,
          })
          if (++count >= 6) break
        }
      }
    }

    // 2. Cross-collection SKU links (orders.items[].sku → products.sku) when an order or product is touched
    const ordersColl = shown.find(c => c.name === 'orders')
    const prodsColl = shown.find(c => c.name === 'products')
    if (ordersColl && prodsColl) {
      const prodBySku = new Map<string, any>(prodsColl.docs.filter(p => p.sku).map(p => [String(p.sku), p]))
      for (const ord of ordersColl.docs) {
        const oh = hl[hlKey('orders', ord._id)]
        if (!oh || oh.kind === 'scan' || !Array.isArray(ord.items)) continue
        for (const it of ord.items) {
          const targetProd = it?.sku ? prodBySku.get(String(it.sku)) : null
          if (!targetProd) continue
          specs.push({
            id: `m-sku-${ord._id}-${targetProd._id}`,
            fromSel: `[data-doc="${CSS.escape(`orders|${ord._id}`)}"]`,
            toSel: `[data-doc="${CSS.escape(`products|${targetProd._id}`)}"]`,
            tone: toneForKind(oh.kind),
          })
          if (specs.length >= 12) break
        }
        if (specs.length >= 12) break
      }
    }
    return specs
  }, [shown, hl, steps])

  return (
    <div className="stack" style={{ gap: 14 }}>
      {data.collections.length > 1 && (
        <div className="row" style={{ gap: 6 }}>
          {data.collections.map(c => (
            <button key={c.name} type="button" className={'chip' + (validPick === c.name ? ' on' : '')} onClick={() => setPick(c.name)}>
              <span className="mono">{c.name}</span>
              <span className="faint mono" style={{ fontSize: 11 }}>{c.docs.length}</span>
            </button>
          ))}
          <button type="button" className={'chip' + (validPick === '__all__' ? ' on' : '')} onClick={() => setPick('__all__')}>
            All ({data.collections.length})
          </button>
        </div>
      )}
      <div className="link-stage" ref={stageRef}>
        <ArrowOverlay stageRef={stageRef} specs={linkSpecs} uid="doc" />
        <div className="stack" style={{ gap: 16 }}>
          {shown.map(c => (
            <div key={c.name}>
              <div className="row" style={{ marginBottom: 8 }}>
                <Icon n="description" style={{ color: 'var(--sky)' }} /><b className="mono">{c.name}</b>
                <span className="faint mono" style={{ fontSize: 11.5 }}>{c.docs.length} documents</span>
                <span className="grow" />
                {c.indexes.map(i => <span key={i} data-doc-idx={`${c.name}|${i}_1`} className="tpill mono">{i}_1</span>)}
              </div>
              <div className="dgrid">
                <AnimatePresence initial={false}>
                  {c.docs.map(d => (
                    <motion.pre
                      key={d._id}
                      data-doc={`${c.name}|${d._id}`}
                      className={'doc ' + cls(hl, c.name, d._id)}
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
  const seqRef = useRef<string[]>([])

  // Track ordered sequence of non-scan touched keys so multi-command / Lua runs draw flow arrows from key to key
  const activeNonScan = useMemo(
    () => data.keys.map(k => k.key).filter(k => hl[hlKey('kv', k)] && hl[hlKey('kv', k)].kind !== 'scan'),
    [data.keys, hl]
  )
  if (Object.keys(hl).length === 0) {
    seqRef.current = []
  } else {
    for (const k of activeNonScan) {
      if (!seqRef.current.includes(k)) seqRef.current.push(k)
    }
    seqRef.current = seqRef.current.filter(k => activeNonScan.includes(k))
  }

  const linkSpecs = useMemo<LinkSpec[]>(() => {
    const seq = seqRef.current
    const specs: LinkSpec[] = []
    for (let i = 0; i + 1 < seq.length && specs.length < 6; i++) {
      const a = seq[i], b = seq[i + 1]
      const h = hl[hlKey('kv', b)]
      specs.push({
        id: `kv-seq-${a}-${b}`,
        fromSel: `[data-kv="${CSS.escape(a)}"]`,
        toSel: `[data-kv="${CSS.escape(b)}"]`,
        tone: toneForKind(h?.kind),
      })
    }
    return specs
  }, [activeNonScan, hl])

  if (!data.keys.length) return <div className="empty">The keyspace is empty. Try <span className="mono">SET greeting hello</span></div>
  const show = (k: any) => k.type === 'hash' ? Object.entries(k.value).map(([a, b]) => `${a}=${b}`).join('  ') : k.type === 'zset' ? Object.entries(k.value).sort((a: any, b: any) => b[1] - a[1]).map(([a, b]) => `${a}:${b}`).join('  ') : Array.isArray(k.value) ? `[${k.value.join(', ')}]` : String(k.value)
  return (
    <div className="link-stage" ref={stageRef}>
      <ArrowOverlay stageRef={stageRef} specs={linkSpecs} uid="kv" />
      <div className="tcard">
        <div className="tscroll" style={{ maxHeight: 380 }}>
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
                          <span className="kv-ptr" style={{ color: TONE_VAR[toneForKind(h.kind)] }} title={h.kind}>
                            <Icon n="east" style={{ fontSize: 15 }} />
                          </span>
                        )}
                        {k.key}
                      </td>
                      <td><span className="tpill">{k.type}</span></td>
                      <td style={{ whiteSpace: 'normal', wordBreak: 'break-word' }}>{show(k)}</td>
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
    <div className="graph" style={{ maxWidth: 880, margin: '0 auto' }}>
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
            <g className="gedge" key={e.id}>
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
                className={c ? 'link-flow' : undefined}
                markerEnd={`url(#garr-${mk})`}
                markerStart={e.type === 'FRIEND' ? `url(#garr-${mk})` : undefined}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ duration: .35 }}
              />
              <text x={(x1 + x2) / 2} y={(y1 + y2) / 2 - 6} textAnchor="middle" style={c ? { fill: c, fontWeight: 600 } : undefined}>{e.type}</text>
            </g>
          )
        })}
        {nodes.map(n => {
          const h = hl[hlKey('node', n.id)]
          const c = color(h?.kind)
          const person = n.label === 'Person'
          const base = person ? 'var(--lilac)' : 'var(--mint)'
          return (
            <motion.g className="gnode" key={n.id} initial={{ opacity: 0, scale: .6 }} animate={{ opacity: 1, scale: 1 }} style={{ transformOrigin: `${n.x}px ${n.y}px` }}>
              {person
                ? <circle cx={n.x} cy={n.y} r={26} fill={c ? `color-mix(in srgb, ${c} 30%, var(--panel))` : 'var(--panel2)'} stroke={c ?? base} strokeWidth={c ? 2.5 : 1.4} />
                : <rect x={n.x - 46} y={n.y - 17} width={92} height={34} rx={9} fill={c ? `color-mix(in srgb, ${c} 30%, var(--panel))` : 'var(--panel2)'} stroke={c ?? base} strokeWidth={c ? 2.5 : 1.4} />}
              <text x={n.x} y={n.y} textAnchor="middle" dominantBaseline="central">{String(n.props.name ?? n.id)}</text>
              {h?.kind === 'lock' && <text x={n.x} y={n.y + (person ? 40 : 30)} textAnchor="middle" style={{ fill: 'var(--coral)', fontSize: 11 }}>locked</text>}
            </motion.g>
          )
        })}
      </svg>
      <div className="legend" style={{ padding: '0 4px' }}>
        <span><i style={{ background: 'var(--panel2)', border: '1.5px solid var(--lilac)', borderRadius: '50%' }} />:Person</span>
        <span><i style={{ background: 'var(--panel2)', border: '1.5px solid var(--mint)' }} />:Product</span>
      </div>
    </div>
  )
}
