// In-browser pgvector: PostgreSQL plus a vector type and distance operators.
//   <->  Euclidean (L2) distance      <=>  cosine distance      <#>  negative inner product
// Distances are exact. An HNSW index is used only when its operator class matches the
// operator in ORDER BY, as in real pgvector.
import alasql from 'alasql'
import { PgEngine, type Res, type Seed } from '../pg'
import type { ExecEvent, Preset, VectorsViz } from '../../../types'
import { T } from '../timing'
import { tableRefs } from '../sqlutil'
import { expandGroupAliases, stripCasts } from './util'

export const parseVec = (v: any): number[] | null => {
  if (Array.isArray(v)) return v.map(Number)
  if (v == null) return null
  const m = String(v).trim().match(/^\[([^\]]*)\]$/)
  return m ? m[1].split(',').map(x => +x.trim()) : null
}
const pair = (a: any, b: any) => {
  const x = parseVec(a), y = parseVec(b)
  if (!x || !y) return null
  if (x.length !== y.length) throw new Error(`different vector dimensions ${x.length} and ${y.length}`)
  return [x, y] as const
}
const dot = (x: readonly number[], y: readonly number[]) => x.reduce((s, v, i) => s + v * y[i], 0)
const A = alasql as any
A.fn.vec_l2 = (a: any, b: any) => { const p = pair(a, b); return p && Math.sqrt(p[0].reduce((s, v, i) => s + (v - p[1][i]) ** 2, 0)) }
A.fn.vec_cos = (a: any, b: any) => { const p = pair(a, b); return p && 1 - dot(p[0], p[1]) / (Math.hypot(...p[0]) * Math.hypot(...p[1]) || 1) }
A.fn.vec_ip = (a: any, b: any) => { const p = pair(a, b); return p && -dot(p[0], p[1]) }

const OPS: Record<string, { fn: string; opclass: string }> = {
  '<->': { fn: 'vec_l2', opclass: 'vector_l2_ops' },
  '<=>': { fn: 'vec_cos', opclass: 'vector_cosine_ops' },
  '<#>': { fn: 'vec_ip', opclass: 'vector_ip_ops' },
}
const OPND = String.raw`(?:'\[[^']*\]'|(?:\w+\.)?\w+)`
const OP_RE = new RegExp(`(${OPND})\\s*(<->|<=>|<#>)\\s*(${OPND})`, 'g')
const fmtVec = (v: number[]) => `[${v.join(',')}]`

// Shop items in three loose groups: things you type and point with, things you look at, things you hear or plug in.
// Dimensions: [input, visual, audio/connect].
const ITEMS: [number, string, number, number[]][] = [
  [10, 'Keyboard', 49, [0.9, 0.1, 0.15]], [11, 'Mouse', 25, [0.85, 0.15, 0.1]], [12, 'Monitor', 189, [0.15, 0.92, 0.1]],
  [13, 'Webcam', 59, [0.25, 0.7, 0.35]], [14, 'Headset', 79, [0.2, 0.1, 0.9]], [15, 'USB cable', 9, [0.45, 0.2, 0.55]],
  [16, 'Trackpad', 89, [0.8, 0.25, 0.05]], [17, 'Laptop stand', 39, [0.3, 0.55, 0.05]], [18, 'Speakers', 69, [0.1, 0.15, 0.85]],
  [19, 'HDMI cable', 12, [0.2, 0.6, 0.5]], [20, 'Microphone', 99, [0.15, 0.2, 0.8]], [21, 'Drawing tablet', 129, [0.75, 0.45, 0.1]],
]
const SEED: Seed = {
  items: {
    meta: {
      columns: [{ name: 'id', type: 'integer', pk: true }, { name: 'name', type: 'text' }, { name: 'price', type: 'numeric(8,2)' }, { name: 'embedding', type: 'vector(3)' }],
      indexes: [{ name: 'items_pkey', column: 'id' }],
    },
    rows: ITEMS.map(([id, name, price, e]) => ({ id, name, price, embedding: fmtVec(e) })),
  },
}

export const VEC_PRESETS: Preset[] = [
  { name: 'Nearest 3', blurb: 'Distance to every item, then keep the 3 closest', query: `SELECT name, price\nFROM items\nORDER BY embedding <-> '[0.85,0.15,0.10]'\nLIMIT 3;` },
  { name: 'Cosine distance', blurb: 'Rank by angle instead of straight-line distance', query: `SELECT name, embedding <=> '[0.20,0.15,0.85]' AS distance\nFROM items\nORDER BY distance\nLIMIT 4;` },
  { name: 'Filter plus similarity', blurb: 'A normal WHERE filter, then semantic ranking', query: `SELECT name, price\nFROM items\nWHERE price < 60\nORDER BY embedding <-> '[0.85,0.15,0.10]'\nLIMIT 3;` },
  { name: 'Create an HNSW index', blurb: 'Then rerun "Nearest 3": no more full scan and sort', query: `CREATE INDEX items_embedding_idx\nON items USING hnsw (embedding vector_l2_ops);` },
  { name: 'Insert an item', blurb: 'A new point appears in the 3D space', query: `INSERT INTO items (name, price, embedding)\nVALUES ('Trackball', 59, '[0.82,0.20,0.08]');` },
  { name: 'Try 5 dimensions', blurb: 'Above 3 dimensions the view becomes a still picture', query: `CREATE TABLE notes (id serial PRIMARY KEY, title text, embedding vector(5));\nINSERT INTO notes (title, embedding) VALUES\n  ('Setup guide', '[0.9,0.1,0.2,0.0,0.3]'),\n  ('Returns policy', '[0.1,0.8,0.1,0.6,0.0]'),\n  ('Shipping times', '[0.2,0.7,0.0,0.7,0.1]');` },
]

interface AnnIndex { table: string; column: string; method: string; opclass: string }

export class VecEngine extends PgEngine {
  declare ann: Record<string, AnnIndex>
  declare lastTable: string | undefined
  declare lastQuery: { table: string; vec: number[]; nearest: any[] } | undefined
  declare usedAnn: boolean

  constructor() { super({ id: 'vec', label: 'pgvector', seed: SEED, presets: VEC_PRESETS }) }

  reset() { super.reset(); this.ann = {}; this.lastTable = undefined; this.lastQuery = undefined; this.usedAnn = false }
  empty() { super.empty(); this.ann = {}; this.lastTable = undefined; this.lastQuery = undefined; this.usedAnn = false }

  execute(q: string, opts: { explainOnly?: boolean } = {}): ExecEvent[] {
    this.usedAnn = false
    return super.execute(q, opts)
  }

  private vectorColumn(table: string) { return this.meta[table]?.columns.find(c => /^vector/i.test(c.type)) }
  private dims(table: string) {
    const col = this.vectorColumn(table)
    const fromType = col?.type.match(/\((\d+)\)/)?.[1]
    if (fromType) return +fromType
    const first = this.rows(table).find(r => col && r[col.name] != null)
    return first && col ? parseVec(first[col.name])?.length ?? 0 : 0
  }

  protected rewrite(sql: string): string {
    const s = stripCasts(sql).replace(OP_RE, (_, a, op, b) => `${OPS[op].fn}(${a}, ${b})`)
    return expandGroupAliases(s)
  }

  /** The distance function, its column and the literal query vector used in ORDER BY, if any. */
  private similarity(sql: string) {
    if (!/\bORDER\s+BY\b/i.test(sql)) return null
    const m = sql.match(/\b(vec_l2|vec_cos|vec_ip)\(\s*(?:\w+\.)?(\w+)\s*,\s*'(\[[^']*\])'\s*\)/i) || sql.match(/\b(vec_l2|vec_cos|vec_ip)\(\s*'(\[[^']*\])'\s*,\s*(?:\w+\.)?(\w+)\s*\)/i)
    if (!m) return null
    const [col, lit] = /^\[/.test(m[2]) ? [m[3], m[2]] : [m[2], m[3]]
    const op = Object.keys(OPS).find(k => OPS[k].fn === m[1].toLowerCase())!
    return { op, col, vec: parseVec(lit)!, limit: +(sql.match(/\bLIMIT\s+(\d+)/i)?.[1] ?? 0) }
  }

  /** Primary keys of the rows the query returns, in order. */
  private nearestIds(sql: string): any[] {
    const ref = tableRefs(sql).find(r => this.has(r.table))
    if (!ref) return []
    const pk = this.pk(ref.table)
    try {
      return (this.db.exec(sql.replace(/^\s*SELECT\s+/i, `SELECT ${ref.alias}.${pk} AS __id, `)) as any[]).map(r => r.__id)
    } catch { return [] }
  }

  protected scanTable(r: { table: string; alias: string }, sql: string, where: string | null, hit: Set<any> | undefined, ev: ExecEvent[]): number | null {
    const sim = this.similarity(sql)
    if (!sim || !this.vectorColumn(r.table)) return null
    const n = this.rows(r.table).length
    const pk = this.pk(r.table)
    const [idxName, idx] = Object.entries(this.ann).find(([, a]) => a.table === r.table && a.column === sim.col) ?? []
    if (idx && idxName && sim.limit && idx.opclass === OPS[sim.op].opclass) {
      const ef = Math.min(n, 40)
      const ids = this.nearestIds(sql)
      ev.push({ type: 'step', label: `Index Scan using ${idxName} on ${r.table}`, ms: T.idx(n) * 1.4, detail: `${idx.method.toUpperCase()} search: starts at the top layer and hops to closer vectors  ·  ${ids.length} nearest, approximate${where ? '  ·  WHERE filter applied after the index scan' : ''}` })
      ev.push({ type: 'touch', kind: 'read', target: r.table, ids })
      this.usedAnn = true
      return ef
    }
    const why = idx && idx.opclass !== OPS[sim.op].opclass ? `  ·  ${idxName} is built for ${idx.opclass}, so it can't serve ${sim.op}` : ''
    ev.push({ type: 'step', label: `Seq Scan on ${r.table}`, ms: T.seq(n) * 1.5, detail: `Computes the distance from the query vector to all ${n} rows${why}` })
    ev.push({ type: 'touch', kind: 'scan', target: r.table, ids: this.rows(r.table).map(x => x[pk]) })
    if (hit) ev.push({ type: 'touch', kind: 'read', target: r.table, ids: [...hit] })
    return n
  }

  protected orderSteps(sql: string, examined: number, ev: ExecEvent[]): boolean {
    const sim = this.similarity(sql)
    if (!sim) return false
    if (!this.usedAnn) ev.push({ type: 'step', label: 'Sort', ms: T.sort(examined), detail: sim.limit ? `top-N heapsort: keeps only the ${sim.limit} smallest distances` : `Order: distance ${sim.op} query vector` })
    if (sim.limit) ev.push({ type: 'step', label: `LIMIT (${Math.min(sim.limit, examined)} rows)`, ms: 0.002 })
    return true
  }

  protected afterSelect(sql: string, _rows: any[], ev: ExecEvent[]) {
    const sim = this.similarity(sql)
    const ref = tableRefs(sql).find(r => this.has(r.table))
    if (!ref || !this.vectorColumn(ref.table)) return
    this.lastTable = ref.table
    this.lastQuery = sim ? { table: ref.table, vec: sim.vec, nearest: this.nearestIds(sql) } : undefined
    ev.push({ type: 'data', data: this.snapshot() })
  }

  protected insert(sql: string, ev: ExecEvent[]): Res {
    const table = sql.match(/INSERT\s+INTO\s+(\w+)/i)?.[1] ?? ''
    if (this.vectorColumn(table)) {
      const want = this.dims(table)
      for (const m of sql.matchAll(/'(\[[^']*\])'/g)) {
        const got = parseVec(m[1])?.length ?? 0
        if (want && got !== want) throw new Error(`expected ${want} dimensions, not ${got}`)
      }
      this.lastTable = table
      this.lastQuery = undefined
    }
    return super.insert(sql, ev)
  }

  protected createTable(sql: string, ev: ExecEvent[]): Res {
    const res = super.createTable(sql, ev)
    const name = sql.match(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)/i)?.[1]
    if (name && this.vectorColumn(name)) { this.lastTable = name; this.lastQuery = undefined; ev.push({ type: 'data', data: this.snapshot() }) }
    return res
  }

  protected createIndex(sql: string, ev: ExecEvent[]): Res {
    const m = sql.match(/ON\s+(\w+)\s+USING\s+(hnsw|ivfflat)\s*\(\s*(\w+)\s*(\w+_ops)?/i)
    const before = new Set(Object.values(this.meta).flatMap(t => t.indexes.map(i => i.name)))
    const res = super.createIndex(sql, ev)
    if (m) {
      const name = Object.values(this.meta).flatMap(t => t.indexes.map(i => i.name)).find(n => !before.has(n))
      if (name) this.ann[name] = { table: m[1], column: m[3], method: m[2].toLowerCase(), opclass: (m[4] || 'vector_l2_ops').toLowerCase() }
    }
    return res
  }

  protected dropIndex(sql: string, ev: ExecEvent[]): Res {
    const res = super.dropIndex(sql, ev)
    const name = sql.match(/DROP\s+INDEX\s+(?:IF\s+EXISTS\s+)?(\w+)/i)?.[1]
    if (name) delete this.ann[name]
    return res
  }

  protected indexBuild(using: string, name: string, table: string, n: number) {
    if (using === 'hnsw') return { label: `Build HNSW graph ${name}`, detail: `Links each of the ${n} vectors to its nearest neighbours, layer by layer (m = 16, ef_construction = 64)` }
    if (using === 'ivfflat') return { label: `Build IVFFlat lists ${name}`, detail: `Clusters the ${n} vectors of ${table} into lists; a search only checks the closest lists` }
    return super.indexBuild(using, name, table, n)
  }

  protected viz(): VectorsViz | undefined {
    const table = this.lastTable && this.vectorColumn(this.lastTable) ? this.lastTable : Object.keys(this.meta).find(t => this.vectorColumn(t))
    if (!table) return undefined
    const col = this.vectorColumn(table)!
    const pk = this.pk(table)
    const label = this.meta[table].columns.find(c => /text|char/i.test(c.type))?.name
    const q = this.lastQuery?.table === table ? this.lastQuery : undefined
    return {
      kind: 'vectors', table, column: col.name, dims: this.dims(table),
      points: this.rows(table).map(r => ({ id: r[pk], label: label ? String(r[label]) : String(r[pk]), vec: parseVec(r[col.name]) ?? [] })),
      query: q?.vec, nearest: q?.nearest,
    }
  }
}
