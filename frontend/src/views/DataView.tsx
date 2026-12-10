import { useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import type { EngineData, NodeData, EdgeData, TableData } from '../types'
import { hlKey, useStore } from '../store'
import { Icon } from '../ui'

type Hl = Record<string, { kind: string; by?: string }>
const cls = (hl: Hl, target: string, id: any) => { const h = hl[hlKey(target, id)]; return h ? 'hl-' + h.kind : '' }
const LockBadge = ({ hl, target, id }: { hl: Hl; target: string; id: any }) => {
  const h = hl[hlKey(target, id)]
  return h?.kind === 'lock' ? <span className="lockb"><Icon n="lock" />{h.by}</span> : null
}

export function DataView({ data, hlOverride, compact }: { data: EngineData | undefined; hlOverride?: Hl; compact?: boolean }) {
  const storeHl = useStore(s => s.hl)
  const hl = hlOverride ?? storeHl
  if (!data) return <div className="empty">No data</div>
  if (data.kind === 'tables') return <Tables tables={data.tables} hl={hl} compact={compact} />
  if (data.kind === 'docs') return <Docs data={data} hl={hl} />
  if (data.kind === 'kv') return <Kv data={data} hl={hl} />
  return <Graph nodes={data.nodes} edges={data.edges} hl={hl} />
}

export function Tables({ tables, hl, compact, defaultSingle }: { tables: TableData[]; hl: Hl; compact?: boolean; defaultSingle?: boolean }) {
  const [pick, setPick] = useState<string>(() => (defaultSingle && tables[0] ? tables[0].name : '__all__'))
  if (!tables.length) return <div className="empty">No tables yet. Try <span className="mono">CREATE TABLE notes (id serial PRIMARY KEY, body text);</span></div>

  const validPick = pick === '__all__' || tables.some(t => t.name === pick) ? pick : (defaultSingle ? tables[0].name : '__all__')
  const shown = validPick === '__all__' ? tables : tables.filter(t => t.name === validPick)

  const countTouches = (tName: string) => {
    const pfx = tName + ':'
    let n = 0
    for (const k of Object.keys(hl)) if (k.startsWith(pfx)) n++
    return n
  }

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
      <div className="tgrid" style={shown.length === 1 ? { gridTemplateColumns: 'minmax(0, 1fr)' } : undefined}>
        {shown.map(t => {
          const pk = t.columns.find(c => c.pk)?.name ?? t.columns[0]?.name
          return (
            <div className="tcard" key={t.name}>
              <div className="th">
                <Icon n="table" style={{ color: 'var(--mint)' }} />
                <b>{t.name}</b>
                <span className="faint mono" style={{ fontSize: 11.5 }}>{t.rows.length} rows</span>
                <span className="grow" />
                {!compact && t.indexes.filter(i => !i.name.endsWith('_pkey')).map(i => <span key={i.name} className="tpill mono" title="B-tree index">{i.name}</span>)}
              </div>
              <div className="tscroll" style={compact ? { maxHeight: 240 } : undefined}>
                <table className="grid">
                  <thead>
                    <tr>{t.columns.map(c => (
                      <th key={c.name} title={`${c.type}${c.fk ? ' → ' + c.fk : ''}`}>
                        {c.name}{c.pk && <span className="colkey">PK</span>}{c.fk && <span className="colfk">FK</span>}{c.indexed && !c.pk && <span className="colix">IX</span>}
                      </th>
                    ))}</tr>
                  </thead>
                  <tbody>
                    <AnimatePresence initial={false}>
                      {t.rows.slice(0, 200).map(r => (
                        <motion.tr key={String(r[pk])} className={cls(hl, t.name, r[pk])} layout="position"
                          initial={{ opacity: 0, x: -12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 16, transition: { duration: .35 } }}>
                          {t.columns.map((c, i) => (
                            <td key={c.name}>{i === 0 && <LockBadge hl={hl} target={t.name} id={r[pk]} />}{fmt(r[c.name])}</td>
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

function Docs({ data, hl }: { data: Extract<EngineData, { kind: 'docs' }>; hl: Hl }) {
  const [pick, setPick] = useState<string>('__all__')
  if (!data.collections.length) return <div className="empty">No collections yet. Insert a document to create one.</div>
  const validPick = pick === '__all__' || data.collections.some(c => c.name === pick) ? pick : '__all__'
  const shown = validPick === '__all__' ? data.collections : data.collections.filter(c => c.name === validPick)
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
      {shown.map(c => (
        <div key={c.name}>
          <div className="row" style={{ marginBottom: 8 }}>
            <Icon n="description" style={{ color: 'var(--sky)' }} /><b className="mono">{c.name}</b>
            <span className="faint mono" style={{ fontSize: 11.5 }}>{c.docs.length} documents</span>
            <span className="grow" />
            {c.indexes.map(i => <span key={i} className="tpill mono">{i}_1</span>)}
          </div>
          <div className="dgrid">
            <AnimatePresence initial={false}>
              {c.docs.map(d => (
                <motion.pre key={d._id} className={'doc ' + cls(hl, c.name, d._id)} layout="position" initial={{ opacity: 0, scale: .96 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: .9 }}>
                  <LockBadge hl={hl} target={c.name} id={d._id} />
                  <Json v={d} />
                </motion.pre>
              ))}
            </AnimatePresence>
          </div>
        </div>
      ))}
    </div>
  )
}

function Kv({ data, hl }: { data: Extract<EngineData, { kind: 'kv' }>; hl: Hl }) {
  if (!data.keys.length) return <div className="empty">The keyspace is empty. Try <span className="mono">SET greeting hello</span></div>
  const show = (k: any) => k.type === 'hash' ? Object.entries(k.value).map(([a, b]) => `${a}=${b}`).join('  ') : k.type === 'zset' ? Object.entries(k.value).sort((a: any, b: any) => b[1] - a[1]).map(([a, b]) => `${a}:${b}`).join('  ') : Array.isArray(k.value) ? `[${k.value.join(', ')}]` : String(k.value)
  return (
    <div className="tcard">
      <div className="tscroll" style={{ maxHeight: 380 }}>
        <table className="grid">
          <thead><tr><th>key</th><th>type</th><th>value</th><th>ttl</th></tr></thead>
          <tbody>
            <AnimatePresence initial={false}>
              {data.keys.map(k => (
                <motion.tr key={k.key} className={cls(hl, 'kv', k.key)} layout="position" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
                  <td>{k.key}</td>
                  <td><span className="tpill">{k.type}</span></td>
                  <td style={{ whiteSpace: 'normal', wordBreak: 'break-word' }}>{show(k)}</td>
                  <td className={k.ttl != null ? '' : 'faint'}>{k.ttl != null ? k.ttl + ' s' : 'none'}</td>
                </motion.tr>
              ))}
            </AnimatePresence>
          </tbody>
        </table>
      </div>
    </div>
  )
}

function Graph({ nodes, edges, hl }: { nodes: NodeData[]; edges: EdgeData[]; hl: Hl }) {
  if (!nodes.length) return <div className="empty">The graph is empty. Try <span className="mono">CREATE (n:Person {'{'}name: "Ana"{'}'})</span></div>
  const pos = Object.fromEntries(nodes.map(n => [n.id, n]))
  const W = 680, H = 390
  const color = (k?: string) => k === 'read' ? 'var(--sky)' : k === 'write' ? 'var(--mint)' : k === 'update' ? 'var(--gold)' : k === 'lock' || k === 'delete' ? 'var(--coral)' : k === 'scan' ? 'var(--lilac)' : undefined
  return (
    <div className="graph" style={{ maxWidth: 880, margin: '0 auto' }}>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Graph of nodes and relationships">
        <defs>
          <marker id="arr" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="var(--faint)" /></marker>
        </defs>
        {edges.map(e => {
          const a = pos[e.from], b = pos[e.to]
          if (!a || !b) return null
          const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1
          const ra = a.label === 'Person' ? 26 : 22, rb = b.label === 'Person' ? 26 : 36
          const x1 = a.x + dx / len * ra, y1 = a.y + dy / len * ra, x2 = b.x - dx / len * rb, y2 = b.y - dy / len * rb
          const h = hl[hlKey('edge', e.id)]
          const c = color(h?.kind)
          return (
            <g className="gedge" key={e.id}>
              <motion.line x1={x1} y1={y1} x2={x2} y2={y2} stroke={c ?? 'var(--line2)'} strokeWidth={c ? 2.6 : 1.3} markerEnd={e.type === 'FRIEND' ? undefined : 'url(#arr)'} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: .4 }} />
              <text x={(x1 + x2) / 2} y={(y1 + y2) / 2 - 5} textAnchor="middle">{e.type}</text>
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
