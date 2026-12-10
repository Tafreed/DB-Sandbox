import type { Diagnostic, EngineData, ExecEvent, MockEngine } from '../../types'
import { T } from './timing'
import { closest, posAt } from './sqlutil'

const seed = () => ({
  orders: {
    indexes: ['_id', 'customer.city'],
    docs: [
      { _id: 'o1', customer: { name: 'Ana', city: 'Lisbon' }, items: [{ sku: 'mouse', qty: 1 }], total: 25, status: 'shipped' },
      { _id: 'o2', customer: { name: 'Ben', city: 'Austin' }, items: [{ sku: 'monitor', qty: 1 }], total: 189, status: 'shipped' },
      { _id: 'o3', customer: { name: 'Ben', city: 'Austin' }, items: [{ sku: 'keyboard', qty: 1 }], total: 49, status: 'pending' },
      { _id: 'o4', customer: { name: 'Ana', city: 'Lisbon' }, items: [{ sku: 'monitor', qty: 1 }, { sku: 'cable', qty: 2 }], total: 207, status: 'shipped' },
      { _id: 'o5', customer: { name: 'Dee', city: 'Austin' }, items: [{ sku: 'cable', qty: 3 }], total: 27, status: 'pending' },
      { _id: 'o6', customer: { name: 'Eli', city: 'Berlin' }, items: [{ sku: 'webcam', qty: 1 }], total: 59, status: 'cancelled' },
    ],
  },
  products: {
    indexes: ['_id', 'sku'],
    docs: [
      { _id: 'p1', sku: 'keyboard', name: 'Keyboard', price: 49, stock: 1, tags: ['input'] },
      { _id: 'p2', sku: 'mouse', name: 'Mouse', price: 25, stock: 8, tags: ['input'] },
      { _id: 'p3', sku: 'monitor', name: 'Monitor', price: 189, stock: 3, tags: ['display'] },
      { _id: 'p4', sku: 'cable', name: 'USB cable', price: 9, stock: 40, tags: ['accessory'] },
    ],
  },
})

export const MONGO_METHODS: Record<string, string> = {
  find: 'find(filter, projection?) → cursor',
  findOne: 'findOne(filter) → document or null',
  countDocuments: 'countDocuments(filter) → number',
  insertOne: 'insertOne(document) → { insertedId }',
  insertMany: 'insertMany([documents]) → { insertedIds }',
  updateOne: 'updateOne(filter, update) → { matchedCount, modifiedCount }',
  updateMany: 'updateMany(filter, update) → { matchedCount, modifiedCount }',
  deleteOne: 'deleteOne(filter) → { deletedCount }',
  deleteMany: 'deleteMany(filter) → { deletedCount }',
  aggregate: 'aggregate([{ $match }, { $group }, { $sort }, …]) → documents',
  createIndex: 'createIndex({ field: 1 }) → index name',
}
export const MONGO_OPS = ['$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$exists', '$and', '$or', '$set', '$inc', '$push', '$unset']

const get = (o: any, path: string) => path.split('.').reduce((v, k) => (v == null ? undefined : Array.isArray(v) && isNaN(+k) ? v.map(x => x?.[k]) : v[k]), o)
const setPath = (o: any, path: string, val: any) => { const ks = path.split('.'); let c = o; ks.slice(0, -1).forEach(k => (c = c[k] ??= {})); c[ks.at(-1)!] = val }
const unsetPath = (o: any, path: string) => { const ks = path.split('.'); let c = o; ks.slice(0, -1).forEach(k => (c = c?.[k])); if (c) delete c[ks.at(-1)!] }

function matchVal(v: any, cond: any): boolean {
  if (cond && typeof cond === 'object' && !Array.isArray(cond) && Object.keys(cond).some(k => k.startsWith('$'))) {
    return Object.entries(cond).every(([op, x]: [string, any]) => {
      if (op === '$eq') return eq(v, x)
      if (op === '$ne') return !eq(v, x)
      if (op === '$gt') return v > x
      if (op === '$gte') return v >= x
      if (op === '$lt') return v < x
      if (op === '$lte') return v <= x
      if (op === '$in') return (x as any[]).some(y => eq(v, y))
      if (op === '$exists') return (v !== undefined) === !!x
      throw new Error(`unknown operator: ${op}`)
    })
  }
  return eq(v, cond)
}
const eq = (v: any, x: any) => (Array.isArray(v) ? v.some(y => JSON.stringify(y) === JSON.stringify(x)) : JSON.stringify(v) === JSON.stringify(x))
export function matches(doc: any, f: any): boolean {
  return Object.entries(f || {}).every(([k, c]: [string, any]) => {
    if (k === '$and') return c.every((s: any) => matches(doc, s))
    if (k === '$or') return c.some((s: any) => matches(doc, s))
    return matchVal(get(doc, k), c)
  })
}

export function fieldPaths(docs: any[]): string[] {
  const out = new Set<string>()
  const walk = (o: any, p: string) => {
    if (o && typeof o === 'object' && !Array.isArray(o)) for (const [k, v] of Object.entries(o)) { const q = p ? `${p}.${k}` : k; out.add(q); walk(v, q) }
    else if (Array.isArray(o) && o[0] && typeof o[0] === 'object') walk(o[0], p)
  }
  docs.forEach(d => walk(d, ''))
  return [...out]
}

function closeParen(s: string, open: number) {
  let d = 0, q: string | null = null
  for (let i = open; i < s.length; i++) {
    const c = s[i]
    if (q) { if (c === q && s[i - 1] !== '\\') q = null; continue }
    if (c === '"' || c === "'") { q = c; continue }
    if (c === '(') d++
    if (c === ')' && --d === 0) return i
  }
  return -1
}
function parseCall(q: string) {
  const src = q.trim().replace(/;\s*$/, '')
  const m = src.match(/^db\.(\w+)\.(\w+)\(/)
  if (!m) throw new Error('Write a call like db.orders.find({ "customer.city": "Austin" })')
  const end = closeParen(src, m[0].length - 1)
  if (end < 0) throw new Error('Missing closing parenthesis')
  let args: any[]
  try { args = new Function(`return [${src.slice(m[0].length, end)}]`)() } catch (e: any) { throw new Error('Could not read the arguments: ' + e.message) }
  const chain: { fn: string; arg: any }[] = []
  let rest = src.slice(end + 1)
  while (rest.trim()) {
    const cm = rest.match(/^\s*\.(\w+)\(/)
    if (!cm) throw new Error(`Unexpected text after the call: ${rest.trim().slice(0, 20)}`)
    const ce = closeParen(rest, cm[0].length - 1)
    const inner = rest.slice(cm[0].length, ce)
    chain.push({ fn: cm[1], arg: inner.trim() ? new Function(`return (${inner})`)() : undefined })
    rest = rest.slice(ce + 1)
  }
  return { coll: m[1], method: m[2], args, chain }
}

export class MongoEngine implements MockEngine {
  id = 'mongo' as const
  lang = 'mongo' as const
  label = 'MongoDB'
  colls: Record<string, { docs: any[]; indexes: string[] }> = seed()
  nextId = 7
  reset() { this.colls = seed(); this.nextId = 7 }
  empty() { this.colls = {}; this.nextId = 1 }
  snapshot(): EngineData {
    return { kind: 'docs', collections: Object.entries(this.colls).map(([name, c]) => ({ name, docs: structuredClone(c.docs), indexes: [...c.indexes] })) }
  }

  presets = [
    { name: 'Find by nested field', blurb: 'Index scan on customer.city', query: `db.orders.find({ "customer.city": "Austin" })` },
    { name: 'Collection scan', blurb: 'No index on status, so every document is read', query: `db.orders.find({ status: "pending" })` },
    { name: 'Range query', blurb: 'Comparison operators', query: `db.orders.find({ total: { $gte: 50 } }).sort({ total: -1 })` },
    { name: 'Update with $push and $inc', blurb: 'Document-level lock, in-place change', query: `db.orders.updateOne(\n  { _id: "o2" },\n  { $push: { items: { sku: "cable", qty: 2 } }, $inc: { total: 18 } }\n)` },
    { name: 'Insert a new shape', blurb: 'No fixed schema: new fields are fine', query: `db.orders.insertOne({\n  customer: { name: "Chen" },\n  items: [{ sku: "mouse", qty: 2 }],\n  total: 50,\n  gift: true\n})` },
    { name: 'Delete cancelled', blurb: 'deleteMany with a filter', query: `db.orders.deleteMany({ status: "cancelled" })` },
  ]

  execute(q: string): ExecEvent[] {
    const ev: ExecEvent[] = []
    try {
      const { coll, method, args, chain } = parseCall(q)
      if (!this.colls[coll]) {
        if (!method.startsWith('insert')) throw new Error(`Collection "${coll}" does not exist. Insert a document to create it.`)
        this.colls[coll] = { docs: [], indexes: ['_id'] }
        ev.push({ type: 'step', label: `Create collection ${coll} implicitly`, ms: 1.4 })
      }
      const c = this.colls[coll]
      const plan = (filter: any) => {
        const keys = Object.keys(filter || {})
        const idx = c.indexes.find(i => keys.includes(i))
        const hits = c.docs.filter(d => matches(d, filter))
        ev.push({ type: 'step', label: 'Parse and plan', ms: T.plan(), detail: idx ? `Winning plan: IXSCAN { ${idx}: 1 } → FETCH` : 'Winning plan: COLLSCAN (no usable index)' })
        if (idx) {
          ev.push({ type: 'step', label: `IXSCAN ${idx}_1`, ms: T.idx(c.docs.length), detail: `${hits.length} keys examined` })
          ev.push({ type: 'step', label: 'FETCH documents', ms: 0.01 + hits.length * 0.004 })
          ev.push({ type: 'touch', kind: 'read', target: coll, ids: hits.map(d => d._id) })
          return { hits, examined: hits.length }
        }
        ev.push({ type: 'step', label: `COLLSCAN ${coll}`, ms: T.seq(c.docs.length) * 1.6, detail: `${c.docs.length} documents examined` })
        ev.push({ type: 'touch', kind: 'scan', target: coll, ids: c.docs.map(d => d._id) })
        ev.push({ type: 'touch', kind: 'read', target: coll, ids: hits.map(d => d._id) })
        return { hits, examined: c.docs.length }
      }
      const commit = () => ev.push({ type: 'step', label: 'Write journal, acknowledge (w:1, j:true)', ms: T.journal() })
      if (method === 'aggregate') {
        const pipe = args[0]
        if (!Array.isArray(pipe)) throw new Error('aggregate() takes an array of stages, like [{ $match: {...} }, { $group: {...} }]')
        const val = (d: any, e: any) => (typeof e === 'string' && e.startsWith('$') ? get(d, e.slice(1)) : e)
        let docs: any[], examined: number
        if (pipe[0]?.$match) { const r = plan(pipe[0].$match); docs = r.hits; examined = r.examined; pipe.shift() }
        else {
          ev.push({ type: 'step', label: 'Parse and plan', ms: T.plan(), detail: `Pipeline with ${pipe.length} stages` })
          ev.push({ type: 'step', label: `COLLSCAN ${coll}`, ms: T.seq(c.docs.length) * 1.6, detail: `${c.docs.length} documents examined` })
          ev.push({ type: 'touch', kind: 'read', target: coll, ids: c.docs.map(d => d._id) })
          docs = c.docs.map(d => structuredClone(d)); examined = c.docs.length
        }
        for (const st of pipe) {
          const [op, spec] = Object.entries(st)[0] as [string, any]
          if (op === '$match') docs = docs.filter(d => matches(d, spec))
          else if (op === '$unwind') { const p = String(spec).slice(1); docs = docs.flatMap(d => (get(d, p) || []).map((x: any) => { const c2 = structuredClone(d); setPath(c2, p, x); return c2 })) }
          else if (op === '$group') {
            const groups = new Map<string, any>()
            for (const d of docs) {
              const id = spec._id === null ? null : typeof spec._id === 'object' ? Object.fromEntries(Object.entries(spec._id).map(([k, e]) => [k, val(d, e)])) : val(d, spec._id)
              const key = JSON.stringify(id)
              const g = groups.get(key) ?? { _id: id, __n: {} }
              for (const [f, acc] of Object.entries(spec).filter(([f]) => f !== '_id') as [string, any][]) {
                const [aop, ae] = Object.entries(acc)[0] as [string, any]
                const v = val(d, ae)
                if (aop === '$sum') g[f] = (g[f] ?? 0) + (+v || 0)
                else if (aop === '$avg') { g.__n[f] = (g.__n[f] ?? 0) + 1; g[f] = (g[f] ?? 0) + (+v || 0) }
                else if (aop === '$max') g[f] = g[f] === undefined || v > g[f] ? v : g[f]
                else if (aop === '$min') g[f] = g[f] === undefined || v < g[f] ? v : g[f]
                else if (aop === '$push') (g[f] ??= []).push(v)
                else throw new Error(`unknown group operator ${aop}`)
              }
              groups.set(key, g)
            }
            docs = [...groups.values()].map(g => { for (const [f, n] of Object.entries(g.__n)) g[f] = +(g[f] / (n as number)).toFixed(2); delete g.__n; return g })
          } else if (op === '$sort') { const [[k, dir]] = Object.entries(spec) as [string, number][]; docs.sort((a, b) => (get(a, k) > get(b, k) ? dir : -dir)) }
          else if (op === '$limit') docs = docs.slice(0, spec)
          else if (op === '$project') docs = docs.map(d => Object.fromEntries(Object.entries(spec).filter(([, v]) => v).map(([k, v]) => [k, v === 1 || v === true ? get(d, k) : val(d, v)])))
          else throw new Error(`Stage ${op} isn't simulated in the mockup. It runs for real once the backend is connected.`)
          ev.push({ type: 'step', label: `${op.slice(1).toUpperCase()} stage`, ms: T.agg(docs.length), detail: `${docs.length} document${docs.length === 1 ? '' : 's'} flow to the next stage` })
        }
        ev.push({ type: 'result', columns: ['document'], rows: docs.map(d => [JSON.stringify(d)]) })
        ev.push({ type: 'done', rowsExamined: examined, rowsOut: docs.length, locks: 'none: snapshot read', note: 'Documents flow through the stages like an assembly line; each stage reshapes them for the next.' })
        return ev
      }
      if (method === 'find' || method === 'findOne' || method === 'countDocuments') {
        const { hits, examined } = plan(args[0])
        let rows = [...hits]
        for (const s of chain) {
          if (s.fn === 'sort') { const [[k, d]] = Object.entries(s.arg) as [string, number][]; rows.sort((a, b) => (get(a, k) > get(b, k) ? d : -d)); ev.push({ type: 'step', label: `SORT by ${k}`, ms: T.sort(rows.length) }) }
          if (s.fn === 'limit') { rows = rows.slice(0, s.arg); ev.push({ type: 'step', label: `LIMIT ${s.arg}`, ms: 0.002 }) }
        }
        if (method === 'findOne') rows = rows.slice(0, 1)
        if (method === 'countDocuments') {
          ev.push({ type: 'result', columns: ['count'], rows: [[hits.length]] })
          ev.push({ type: 'done', rowsExamined: examined, rowsOut: 1, locks: 'none: snapshot read' })
          return ev
        }
        const proj = args[1]
        const shown = proj ? rows.map(d => Object.fromEntries(Object.keys(proj).filter(k => proj[k]).concat('_id').map(k => [k, get(d, k)]))) : rows
        ev.push({ type: 'result', columns: ['document'], rows: shown.map(d => [JSON.stringify(d)]) })
        ev.push({ type: 'done', rowsExamined: examined, rowsOut: rows.length, locks: 'none: snapshot read', note: examined > rows.length * 2 ? 'Examined many more documents than returned. An index on the filter field would help.' : 'The customer is embedded in each order, so no join was needed.' })
        return ev
      }
      if (method === 'insertOne' || method === 'insertMany') {
        const docs = method === 'insertOne' ? [args[0]] : args[0]
        if (!docs?.length || docs.some((d: any) => typeof d !== 'object')) throw new Error('insert needs a document object')
        ev.push({ type: 'step', label: 'Validate documents', ms: 0.02, detail: 'No schema validator on this collection, so any shape is accepted' })
        const ids: string[] = []
        for (const d of docs) {
          const doc = { _id: d._id ?? `o${this.nextId++}`, ...d }
          if (c.docs.find(x => x._id === doc._id)) throw new Error(`E11000 duplicate key error collection: shop.${coll} index: _id_ dup key: { _id: "${doc._id}" }`)
          c.docs.push(doc); ids.push(doc._id)
        }
        ev.push({ type: 'step', label: `Write ${ids.length} document${ids.length > 1 ? 's' : ''}`, ms: T.heapWrite() * ids.length })
        ev.push({ type: 'data', data: this.snapshot() })
        ev.push({ type: 'touch', kind: 'write', target: coll, ids })
        ev.push({ type: 'step', label: `Update indexes: ${c.indexes.join(', ')}`, ms: T.idxWrite() * c.indexes.length })
        commit()
        ev.push({ type: 'result', columns: ['acknowledged', 'insertedIds'], rows: [[true, ids.join(', ')]] })
        ev.push({ type: 'done', rowsExamined: 0, rowsOut: ids.length, locks: 'intent lock on the collection, document lock on the new documents' })
        return ev
      }
      if (method === 'updateOne' || method === 'updateMany') {
        const { hits, examined } = plan(args[0])
        const targets = method === 'updateOne' ? hits.slice(0, 1) : hits
        const upd = args[1] || {}
        if (!Object.keys(upd).every(k => k.startsWith('$'))) throw new Error('Update document requires atomic operators like $set or $inc')
        if (targets.length) {
          ev.push({ type: 'step', label: `Take document lock${targets.length > 1 ? 's' : ''}`, ms: T.lock() })
          ev.push({ type: 'touch', kind: 'lock', target: coll, ids: targets.map(d => d._id), by: 'you' })
          for (const d of targets) for (const [op, fields] of Object.entries(upd) as [string, any][]) for (const [k, v] of Object.entries(fields)) {
            if (op === '$set') setPath(d, k, v)
            else if (op === '$inc') setPath(d, k, (get(d, k) || 0) + (v as number))
            else if (op === '$push') { const a = get(d, k) || []; if (!Array.isArray(a)) throw new Error(`The field '${k}' must be an array`); a.push(v); setPath(d, k, a) }
            else if (op === '$unset') unsetPath(d, k)
            else throw new Error(`Unknown modifier: ${op}`)
          }
          ev.push({ type: 'step', label: `Apply ${Object.keys(upd).join(', ')}`, ms: T.heapWrite() * targets.length })
          ev.push({ type: 'data', data: this.snapshot() })
          ev.push({ type: 'touch', kind: 'update', target: coll, ids: targets.map(d => d._id) })
          commit()
          ev.push({ type: 'release', target: coll, ids: targets.map(d => d._id) })
        }
        ev.push({ type: 'result', columns: ['matchedCount', 'modifiedCount'], rows: [[method === 'updateOne' ? Math.min(1, hits.length) : hits.length, targets.length]] })
        ev.push({ type: 'done', rowsExamined: examined, rowsOut: targets.length, locks: targets.length ? 'document-level lock until the write is journaled' : 'none', note: 'A single-document update is atomic, even when it changes nested arrays.' })
        return ev
      }
      if (method === 'deleteOne' || method === 'deleteMany') {
        const { hits, examined } = plan(args[0])
        const targets = method === 'deleteOne' ? hits.slice(0, 1) : hits
        if (targets.length) {
          ev.push({ type: 'touch', kind: 'delete', target: coll, ids: targets.map(d => d._id) })
          ev.push({ type: 'step', label: `Delete ${targets.length} document${targets.length > 1 ? 's' : ''}`, ms: T.heapWrite() * targets.length })
          c.docs = c.docs.filter(d => !targets.includes(d))
          commit()
          ev.push({ type: 'data', data: this.snapshot() })
        }
        ev.push({ type: 'result', columns: ['deletedCount'], rows: [[targets.length]] })
        ev.push({ type: 'done', rowsExamined: examined, rowsOut: targets.length, locks: 'document-level locks' })
        return ev
      }
      if (method === 'createIndex') {
        const field = Object.keys(args[0] || {})[0]
        if (!field) throw new Error('createIndex needs a key like { status: 1 }')
        if (!c.indexes.includes(field)) c.indexes.push(field)
        ev.push({ type: 'step', label: `Scan ${coll} and build index ${field}_1`, ms: T.build(c.docs.length) })
        ev.push({ type: 'touch', kind: 'scan', target: coll, ids: c.docs.map(d => d._id) })
        ev.push({ type: 'data', data: this.snapshot() })
        ev.push({ type: 'result', columns: ['index'], rows: [[`${field}_1`]] })
        ev.push({ type: 'done', rowsExamined: c.docs.length, rowsOut: 0, locks: 'exclusive collection lock only at the start and end of the build' })
        return ev
      }
      throw new Error(`${method}() isn't simulated in the mockup. It runs for real once the backend is connected.`)
    } catch (e: any) {
      return [...ev, { type: 'error', message: e.message }]
    }
  }

  validate(q: string): Diagnostic[] {
    if (!q.trim()) return []
    const out: Diagnostic[] = []
    const m = q.match(/db\.(\w+)\.(\w+)/)
    if (m) {
      const p = posAt(q, m.index! + 3)
      if (!this.colls[m[1]]) out.push({ message: `Collection "${m[1]}" does not exist${closest(m[1], Object.keys(this.colls)) ? `. Did you mean "${closest(m[1], Object.keys(this.colls))}"?` : ''}`, line: p.line, col: p.col, endCol: p.col + m[1].length, severity: 'warning' })
      if (!MONGO_METHODS[m[2]]) { const p2 = posAt(q, m.index! + 4 + m[1].length); out.push({ message: `Unknown method ${m[2]}()`, line: p2.line, col: p2.col, endCol: p2.col + m[2].length, severity: 'error' }) }
    }
    try { parseCall(q) } catch (e: any) { if (!out.length) out.push({ message: e.message, line: 1, col: 1, endCol: (q.split('\n')[0] || '').length + 1, severity: 'error' }) }
    return out
  }
}
