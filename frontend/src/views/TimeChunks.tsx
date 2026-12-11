import { useEffect, useMemo, useRef, useState } from 'react'
import type { ChunksViz } from '../types'
import { hlKey, useStore } from '../store'
import { Icon, cssVars, cx } from '../ui'
import css from './TimeChunks.module.scss'

// Interactive picture of a TimescaleDB hypertable: one band per chunk, a line per series.
// Hover for details, click a chunk to select its rows, toggle series, drag to pick a window.

const W = 1000, H = 250, PAD_L = 46, PAD_R = 14, TOP = 34, BOTTOM = 214
const COLORS = ['var(--lilac)', 'var(--mint)', 'var(--coral)', 'var(--sky)', 'var(--gold)']
const ms = (ts: string) => Date.parse(ts.trim().replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00'))
const iso = (t: number) => new Date(t).toISOString().slice(0, 19).replace('T', ' ') + '+00'
const day = (t: number) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })
const clock = (t: number) => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC', hour12: false }) + ' UTC'
const chunkNo = (name: string) => name.match(/_(\d+)_chunk$/)?.[1] ?? name

type Tip = { x: number; y: number; lines: string[] }

export function TimeChunks({ viz }: { viz: ChunksViz }) {
  const engine = useStore(s => s.engine)
  const running = useStore(s => s.running)
  const [hidden, setHidden] = useState<Set<string>>(new Set())
  const [selected, setSelected] = useState<string | null>(null)
  const [tip, setTip] = useState<Tip | null>(null)
  const [drag, setDrag] = useState<{ a: number; b: number; done: boolean } | null>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  // a new query result replaces any selection or window the user had picked
  const scannedKey = viz.scanned?.join(',')
  useEffect(() => { setSelected(null); setDrag(null) }, [scannedKey])

  const keys = useMemo(() => [...new Set(viz.series.map(p => p.key))], [viz.series])
  const color = (k: string) => COLORS[keys.indexOf(k) % COLORS.length]
  const chunks = viz.chunks.map(c => ({ ...c, a: ms(c.from), b: ms(c.to) }))
  const t0 = chunks.length ? Math.min(...chunks.map(c => c.a)) : 0
  const t1 = chunks.length ? Math.max(...chunks.map(c => c.b)) : 1
  const x = (t: number) => PAD_L + ((t - t0) / (t1 - t0 || 1)) * (W - PAD_L - PAD_R)
  const tAt = (px: number) => t0 + ((px - PAD_L) / (W - PAD_L - PAD_R)) * (t1 - t0)
  const shown = viz.series.filter(p => !hidden.has(p.key))
  const vals = shown.map(p => p.value)
  const vMin = vals.length ? Math.min(...vals) : 0, vMax = vals.length ? Math.max(...vals) : 1
  const pad = (vMax - vMin) * 0.12 || 1
  const y = (v: number) => BOTTOM - 8 - ((v - (vMin - pad)) / (vMax - vMin + 2 * pad)) * (BOTTOM - TOP - 30)
  const scanned = viz.scanned ? new Set(viz.scanned) : null

  // pointer position in SVG units
  const svgX = (e: React.MouseEvent) => {
    const r = svgRef.current!.getBoundingClientRect()
    return Math.min(W - PAD_R, Math.max(PAD_L, ((e.clientX - r.left) / r.width) * W))
  }
  const place = (e: React.MouseEvent) => {
    const r = svgRef.current!.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }

  const pickChunk = (name: string) => {
    const c = chunks.find(k => k.name === name)
    if (!c || selected === name) { setSelected(null); useStore.setState({ hl: {} }); return }
    setSelected(name)
    const ids = viz.series.filter(p => { const t = ms(p.ts); return t >= c.a && t < c.b }).map(p => p.id)
    useStore.setState({ hl: Object.fromEntries(ids.map(id => [hlKey(viz.table, id), { kind: 'read' as const }])) })
  }

  const win = drag && drag.done ? [tAt(Math.min(drag.a, drag.b)), tAt(Math.max(drag.a, drag.b))] as const : null
  const winChunks = win ? chunks.filter(c => c.b > win[0] && c.a <= win[1]) : []
  const winQuery = win ? `SELECT ${viz.timeColumn}${viz.seriesColumn ? `, ${viz.seriesColumn}` : ''}${viz.valueColumn ? `, ${viz.valueColumn}` : ''}\nFROM ${viz.table}\nWHERE ${viz.timeColumn} BETWEEN '${iso(win[0])}' AND '${iso(win[1])}'\nORDER BY ${viz.timeColumn};` : ''
  const sel = chunks.find(c => c.name === selected)

  return (
    <div className={css.wrap}>
      <div className={css.bar}>
        <span className={css.title}><Icon n="view_week" size={16} tone="sky" /><b>{viz.table}</b><span className="faint">{chunks.length} chunks · 1 day each</span></span>
        <span className="grow" />
        {keys.length > 1 && keys.map(k => (
          <button key={k} type="button" className={cx('chip', !hidden.has(k) && 'on', css.key)} onClick={() => setHidden(h => { const n = new Set(h); n.has(k) ? n.delete(k) : n.add(k); return n })} aria-pressed={!hidden.has(k)} title={`Show or hide ${k}`}>
            <i style={cssVars({ '--c': color(k) })} />{k}
          </button>
        ))}
      </div>

      <div className={css.stage}>
        <svg ref={svgRef} className={css.svg} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Chunks of ${viz.table} over time`}
          onMouseDown={e => { if ((e.target as Element).closest('[data-point]')) return; const p = svgX(e); setDrag({ a: p, b: p, done: false }) }}
          onMouseMove={e => { if (drag && !drag.done) setDrag({ ...drag, b: svgX(e) }) }}
          onMouseUp={() => { if (!drag) return; if (Math.abs(drag.b - drag.a) < 6) { setDrag(null); return } setDrag({ ...drag, done: true }) }}
          onMouseLeave={() => { setTip(null); if (drag && !drag.done) setDrag(null) }}>
          {chunks.map((c, i) => {
            const state = scanned ? (scanned.has(c.name) ? css.scanned : css.excluded) : ''
            return (
              <g key={c.name} className={cx(css.chunk, state, selected === c.name && css.selected)}
                onClick={() => { if (!drag?.done) pickChunk(c.name) }}
                onMouseMove={e => { if (drag && !drag.done) return; const p = place(e); setTip({ ...p, lines: [`chunk ${chunkNo(c.name)}  ·  ${c.name}`, `${day(c.a)} 00:00 to ${day(c.b)} 00:00 UTC`, `${c.rows} rows${c.compressed ? '  ·  compressed' : ''}`, scanned ? (scanned.has(c.name) ? 'scanned by the last query' : 'skipped by the last query') : 'click to select its rows'] }) }}
                onMouseLeave={() => setTip(null)}>
                <rect x={x(c.a) + 1} y={TOP - 22} width={Math.max(0, x(c.b) - x(c.a) - 2)} height={BOTTOM - TOP + 22} rx={8} className={i % 2 ? css.bandB : css.bandA} />
                <text x={x(c.a) + 10} y={TOP - 6} className={css.chunkLabel}>chunk {chunkNo(c.name)}<tspan className={css.rows}>  {c.rows} rows</tspan></text>
                {c.compressed && <text x={x(c.b) - 10} y={TOP - 6} textAnchor="end" className={css.zip}>compressed</text>}
                <text x={x(c.a) + 6} y={H - 14} className={css.tick}>{day(c.a)}</text>
              </g>
            )
          })}
          {keys.filter(k => !hidden.has(k)).map(k => {
            const pts = shown.filter(p => p.key === k).sort((a, b) => ms(a.ts) - ms(b.ts))
            return (
              <g key={k} style={cssVars({ '--c': color(k) })}>
                <polyline className={css.line} points={pts.map(p => `${x(ms(p.ts))},${y(p.value)}`).join(' ')} />
                {pts.map(p => (
                  <circle key={String(p.id)} data-point cx={x(ms(p.ts))} cy={y(p.value)} r={4} className={css.dot}
                    onMouseMove={e => setTip({ ...place(e), lines: [`${k}`, clock(ms(p.ts)), `${viz.valueColumn || 'value'} = ${p.value}`] })}
                    onMouseLeave={() => setTip(null)} />
                ))}
              </g>
            )
          })}
          {drag && <rect x={Math.min(drag.a, drag.b)} y={TOP - 22} width={Math.abs(drag.b - drag.a)} height={BOTTOM - TOP + 22} className={css.brush} />}
          <text x={PAD_L - 8} y={y(vMax)} textAnchor="end" className={css.tick}>{vMax}</text>
          <text x={PAD_L - 8} y={y(vMin)} textAnchor="end" className={css.tick}>{vMin}</text>
        </svg>
        {tip && <div className={css.tip} style={cssVars({ '--x': `${tip.x + 14}px`, '--y': `${tip.y + 14}px` })}>{tip.lines.map((l, i) => <div key={i} className={i ? undefined : css.tipHead}>{l}</div>)}</div>}
      </div>

      <div className={css.foot}>
        {win ? (
          <div className={css.card}>
            <Icon n="date_range" size={16} tone="lilac" />
            <span><b>Window</b> {clock(win[0])} to {clock(win[1])}  ·  touches {winChunks.length} of {chunks.length} chunks</span>
            <span className="grow" />
            <button type="button" onClick={() => useStore.getState().setQuery(engine, winQuery)}><Icon n="edit" />Put in editor</button>
            <button type="button" className="primary" disabled={running} onClick={() => { useStore.getState().setQuery(engine, winQuery); useStore.getState().run(winQuery) }}><Icon n="play_arrow" />Run it</button>
            <button type="button" className="ghost" onClick={() => setDrag(null)} aria-label="Clear the window"><Icon n="close" /></button>
          </div>
        ) : sel ? (
          <div className={css.card}>
            <Icon n="view_week" size={16} tone="sky" />
            <span><b>chunk {chunkNo(sel.name)}</b> <span className="mono faint">{sel.name}</span>  ·  {day(sel.a)} to {day(sel.b)}  ·  {sel.rows} rows, highlighted below{sel.compressed ? '  ·  compressed into column batches' : ''}</span>
            <span className="grow" />
            <button type="button" className="ghost" onClick={() => pickChunk(sel.name)} aria-label="Clear the selection"><Icon n="close" /></button>
          </div>
        ) : (
          <span className="faint">Hover for details, click a chunk to select its rows, or drag across the chart to pick a time window and query it.{scanned ? ` The last query scanned ${scanned.size} of ${chunks.length} chunks.` : ''}</span>
        )}
      </div>
    </div>
  )
}
