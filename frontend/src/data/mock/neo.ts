import type { Diagnostic, EdgeData, EngineData, ExecEvent, MockEngine, NodeData } from '../../types'
import { T } from './timing'
import { closest } from './sqlutil'

const seed = () => {
  const P = (id: string, name: string, x: number, y: number, extra = {}): NodeData => ({ id, label: 'Person', props: { name, ...extra }, x, y })
  const R = (id: string, name: string, price: number, x: number, y: number): NodeData => ({ id, label: 'Product', props: { name, price }, x, y })
  const nodes = [
    P('ana', 'Ana', 140, 70, { city: 'Lisbon' }), P('ben', 'Ben', 300, 150, { city: 'Austin' }), P('chen', 'Chen', 150, 250, { city: 'Osaka' }),
    P('dee', 'Dee', 310, 320, { city: 'Austin' }), P('eli', 'Eli', 60, 160, { city: 'Berlin' }),
    R('kb', 'Keyboard', 49, 560, 60), R('mo', 'Mouse', 25, 600, 160), R('mn', 'Monitor', 189, 560, 260), R('wc', 'Webcam', 59, 470, 340),
  ]
  let i = 0
  const E = (type: string, from: string, to: string): EdgeData => ({ id: 'r' + i++, type, from, to })
  const edges = [
    E('FRIEND', 'ana', 'ben'), E('FRIEND', 'ben', 'chen'), E('FRIEND', 'chen', 'dee'), E('FRIEND', 'ana', 'eli'),
    E('BOUGHT', 'ana', 'mo'), E('BOUGHT', 'ana', 'mn'), E('BOUGHT', 'ben', 'mn'), E('BOUGHT', 'ben', 'kb'), E('BOUGHT', 'dee', 'mo'), E('BOUGHT', 'eli', 'wc'),
  ]
  return { nodes, edges, next: i }
}

interface NPat { v: string; label?: string; props?: Record<string, any> }
interface RPat { v: string; type?: string; dir: 'out' | 'in' | 'any' }
type Chain = { nodes: NPat[]; rels: RPat[] }
type Binding = Record<string, { kind: 'node'; n: NodeData } | { kind: 'rel'; e: EdgeData }>

const NODE_RE = /\(\s*(\w*)\s*(?::\s*(\w+))?\s*(\{[^}]*\})?\s*\)/y
const REL_RE = /\s*(<)?-\s*\[\s*(\w*)\s*(?::\s*(\w+))?\s*\]\s*-(>)?\s*/y
let anon = 0
const props = (s?: string) => (s ? new Function(`return (${s})`)() : undefined)

function parseChain(s: string): Chain {
  const nodes: NPat[] = [], rels: RPat[] = []
  let i = 0
  const node = () => {
    NODE_RE.lastIndex = i
    const m = NODE_RE.exec(s)
    if (!m) throw new Error(`Invalid input near "${s.slice(i, i + 20)}". Expected a node like (p:Person {name: "Ana"}).`)
    nodes.push({ v: m[1] || `_n${anon++}`, label: m[2], props: props(m[3]) })
    i = NODE_RE.lastIndex
  }
  node()
  while (i < s.trim().length) {
    REL_RE.lastIndex = i
    const r = REL_RE.exec(s)
    if (!r) throw new Error(`Invalid input near "${s.slice(i, i + 20)}". Relationships look like -[:BOUGHT]->`)
    rels.push({ v: r[2] || `_r${anon++}`, type: r[3], dir: r[1] ? 'in' : r[4] ? 'out' : 'any' })
    i = REL_RE.lastIndex
    node()
  }
  return { nodes, rels }
}
const splitPatterns = (s: string) => { const out: string[] = []; let d = 0, cur = ''; for (const c of s) { if ('([{'.includes(c)) d++; if (')]}'.includes(c)) d--; if (c === ',' && d === 0) { out.push(cur.trim()); cur = '' } else cur += c } if (cur.trim()) out.push(cur.trim()); return out }

export class NeoEngine implements MockEngine {
  id = 'neo' as const
  lang = 'cypher' as const
  label = 'Neo4j'
  g = seed()
  reset() { this.g = seed() }
  empty() { this.g = { nodes: [], edges: [], next: 0 } }
  snapshot(): EngineData { return { kind: 'graph', nodes: structuredClone(this.g.nodes), edges: structuredClone(this.g.edges) } }
  labels = () => [...new Set(this.g.nodes.map(n => n.label))]
  relTypes = () => [...new Set(this.g.edges.map(e => e.type))]
  propKeys = () => [...new Set(this.g.nodes.flatMap(n => Object.keys(n.props)))]

  presets = [
    { name: 'Friends of Ana bought', blurb: 'Two hops, no joins', query: `MATCH (a:Person {name: "Ana"})-[:FRIEND]-(f)-[:BOUGHT]->(p:Product)\nRETURN f.name AS friend, p.name AS product` },
    { name: 'Who bought a Monitor', blurb: 'Follow relationships backwards', query: `MATCH (p:Person)-[:BOUGHT]->(m:Product {name: "Monitor"})\nRETURN p.name, p.city` },
    { name: 'Friends of friends', blurb: 'Recommendation-style traversal', query: `MATCH (a:Person {name: "Ben"})-[:FRIEND]-(f)-[:FRIEND]-(fof)\nWHERE fof.name <> "Ben"\nRETURN DISTINCT fof.name` },
    { name: 'Add a purchase', blurb: 'Locks both nodes, writes a relationship', query: `MATCH (c:Person {name: "Chen"}), (m:Product {name: "Mouse"})\nCREATE (c)-[:BOUGHT]->(m)` },
    { name: 'Add a person', blurb: 'Create a node and a relationship', query: `MATCH (d:Person {name: "Dee"})\nCREATE (f:Person {name: "Fay", city: "Lisbon"})-[:FRIEND]->(d)` },
    { name: 'Delete with relationships', blurb: 'Fails without DETACH', query: `MATCH (e:Person {name: "Eli"})\nDELETE e` },
  ]

  private findNodes(p: NPat) { return this.g.nodes.filter(n => (!p.label || n.label === p.label) && Object.entries(p.props || {}).every(([k, v]) => n.props[k] === v)) }

  private match(chains: Chain[], ev: ExecEvent[], where?: string) {
    let bindings: Binding[] = [{}]
    let examined = 0
    for (const ch of chains) {
      const first = ch.nodes[0]
      const next: Binding[] = []
      const seek = first.label && first.props?.name !== undefined
      const bound = bindings[0]?.[first.v]
      if (!bound) {
        const cands = this.findNodes(first)
        examined += seek ? cands.length : first.label ? this.g.nodes.filter(n => n.label === first.label).length : this.g.nodes.length
        ev.push({ type: 'step', label: seek ? `NodeIndexSeek :${first.label}(name)` : first.label ? `NodeByLabelScan :${first.label}` : 'AllNodesScan', ms: seek ? T.idx(this.g.nodes.length) : T.seq(this.g.nodes.length) * 3, detail: `${cands.length} start node${cands.length === 1 ? '' : 's'}` })
        if (!seek) ev.push({ type: 'touch', kind: 'scan', target: 'node', ids: (first.label ? this.g.nodes.filter(n => n.label === first.label) : this.g.nodes).map(n => n.id) })
        ev.push({ type: 'touch', kind: 'read', target: 'node', ids: cands.map(n => n.id) })
        for (const b of bindings) for (const n of cands) next.push({ ...b, [first.v]: { kind: 'node', n } })
      } else next.push(...bindings)
      bindings = next
      ch.rels.forEach((r, i) => {
        const to = ch.nodes[i + 1], from = ch.nodes[i]
        const out: Binding[] = []
        for (const b of bindings) {
          const a = (b[from.v] as any).n as NodeData
          for (const e of this.g.edges) {
            if (r.type && e.type !== r.type) continue
            let other: string | null = null
            if ((r.dir === 'out' || r.dir === 'any') && e.from === a.id) other = e.to
            else if ((r.dir === 'in' || r.dir === 'any') && e.to === a.id) other = e.from
            if (!other) continue
            examined++
            const n = this.g.nodes.find(x => x.id === other)!
            if (to.label && n.label !== to.label) continue
            if (to.props && !Object.entries(to.props).every(([k, v]) => n.props[k] === v)) continue
            const prev = b[to.v] as any
            if (prev && prev.n.id !== n.id) continue
            if (Object.values(b).some((x: any) => x.kind === 'rel' && x.e.id === e.id)) continue
            out.push({ ...b, [r.v]: { kind: 'rel', e }, [to.v]: { kind: 'node', n } })
          }
        }
        bindings = out
        ev.push({ type: 'step', label: `Expand (${from.v.startsWith('_') ? '' : from.v})${r.dir === 'in' ? '<-' : '-'}[:${r.type ?? '*'}]${r.dir === 'out' ? '->' : '-'}(${to.v.startsWith('_') ? '' : to.v})`, ms: T.hop(out.length), detail: `${out.length} path${out.length === 1 ? '' : 's'} so far · follows stored pointers, no join` })
        ev.push({ type: 'touch', kind: 'read', target: 'edge', ids: out.map(b => (b[r.v] as any).e.id) })
        ev.push({ type: 'touch', kind: 'read', target: 'node', ids: out.map(b => (b[to.v] as any).n.id) })
      })
    }
    if (where) {
      const conds = where.split(/\s+AND\s+/i).map(c => c.match(/^\s*(\w+)\.(\w+)\s*(=|<>|>=|<=|>|<)\s*(.+?)\s*$/))
      if (conds.some(c => !c)) throw new Error('This mockup supports WHERE conditions like p.name = "Ana" joined with AND.')
      const before = bindings.length
      bindings = bindings.filter(b => conds.every(c => {
        const [, v, k, op, raw] = c!
        const x = (b[v] as any)?.n?.props[k], y = props(raw)
        return op === '=' ? x === y : op === '<>' ? x !== y : op === '>' ? x > y : op === '<' ? x < y : op === '>=' ? x >= y : x <= y
      }))
      ev.push({ type: 'step', label: 'Filter', ms: 0.004 + before * 0.001, detail: `${before} → ${bindings.length} rows` })
    }
    return { bindings, examined }
  }

  execute(q: string): ExecEvent[] {
    const ev: ExecEvent[] = []
    try {
      const src = q.trim().replace(/;\s*$/, '')
      if (!src) throw new Error('Type a Cypher query first.')
      const m = src.match(/^(?:MATCH\s+([\s\S]+?)(?:\s+WHERE\s+([\s\S]+?))?\s+)?(RETURN|CREATE|SET|DETACH\s+DELETE|DELETE)\s+([\s\S]+)$/i)
      if (!m) throw new Error('This mockup supports MATCH … RETURN, MATCH … CREATE, CREATE, MATCH … SET and MATCH … DELETE.')
      const [, matchPart, where, verbRaw, rest] = m
      const verb = verbRaw.toUpperCase().replace(/\s+/, ' ')
      ev.push({ type: 'step', label: 'Parse and plan', ms: T.plan() })
      const chains = matchPart ? splitPatterns(matchPart).map(parseChain) : []
      const { bindings, examined } = chains.length ? this.match(chains, ev, where) : { bindings: [{}] as Binding[], examined: 0 }
      const commit = () => ev.push({ type: 'step', label: 'Commit to the transaction log', ms: T.wal() * 0.9 })
      if (verb === 'RETURN') {
        let body = rest.trim(), limit = Infinity
        const lm = body.match(/\s+LIMIT\s+(\d+)\s*$/i); if (lm) { limit = +lm[1]; body = body.slice(0, lm.index) }
        const distinct = /^DISTINCT\s+/i.test(body); if (distinct) body = body.replace(/^DISTINCT\s+/i, '')
        const items = splitPatterns(body).map(it => { const am = it.match(/^(.+?)\s+AS\s+(\w+)$/i); return { expr: (am ? am[1] : it).trim(), name: am ? am[2] : it.trim() } })
        const val = (b: Binding, e: string) => {
          if (/^count\(\s*\*\s*\)$/i.test(e)) return bindings.length
          const pm = e.match(/^(\w+)\.(\w+)$/); if (pm) return (b[pm[1]] as any)?.n?.props[pm[2]] ?? null
          const x = b[e] as any
          if (!x) throw new Error(`Variable \`${e}\` not defined`)
          return x.kind === 'node' ? `(:${x.n.label} ${JSON.stringify(x.n.props)})` : `[:${x.e.type}]`
        }
        let rows = items.some(i => /^count\(/i.test(i.expr)) ? [items.map(i => val(bindings[0] || {}, i.expr))] : bindings.map(b => items.map(i => val(b, i.expr)))
        if (distinct) rows = [...new Map(rows.map(r => [JSON.stringify(r), r])).values()]
        rows = rows.slice(0, limit)
        ev.push({ type: 'step', label: `Produce ${rows.length} result row${rows.length === 1 ? '' : 's'}`, ms: 0.005 + rows.length * 0.001 })
        ev.push({ type: 'result', columns: items.map(i => i.name), rows })
        ev.push({ type: 'done', rowsExamined: examined, rowsOut: rows.length, locks: 'none: read', note: 'Each hop follows a pointer stored on the node, so cost depends on paths walked, not table size.' })
        return ev
      }
      if (verb === 'CREATE') {
        const made: string[] = [], madeEdges: string[] = []
        const lockIds = new Set<string>()
        for (const b of bindings) {
          for (const ch of splitPatterns(rest).map(parseChain)) {
            const ids = ch.nodes.map(np => {
              const x = b[np.v] as any
              if (x?.kind === 'node') { lockIds.add(x.n.id); return x.n.id }
              if (!np.label) throw new Error(`Variable \`${np.v}\` not defined. New nodes need a label, like (n:Person {name: "Fay"}).`)
              const id = np.v + '_' + (this.g.next++)
              const anchor = [...lockIds].map(i => this.g.nodes.find(n => n.id === i)!).find(Boolean)
              this.g.nodes.push({ id, label: np.label, props: np.props || {}, x: anchor ? Math.max(50, anchor.x - 90 + Math.random() * 40) : 120 + Math.random() * 440, y: anchor ? Math.max(40, anchor.y - 60) : 60 + Math.random() * 280 })
              b[np.v] = { kind: 'node', n: this.g.nodes.at(-1)! }
              made.push(id)
              return id
            })
            ch.rels.forEach((r, i) => {
              if (!r.type) throw new Error('A new relationship needs a type, like -[:BOUGHT]->')
              if (r.dir === 'any') throw new Error('Only directed relationships can be created. Use -> or <-.')
              const [from, to] = r.dir === 'out' ? [ids[i], ids[i + 1]] : [ids[i + 1], ids[i]]
              const id = 'r' + this.g.next++
              this.g.edges.push({ id, type: r.type, from, to }); madeEdges.push(id)
            })
          }
        }
        if (lockIds.size) {
          ev.push({ type: 'step', label: `Lock ${lockIds.size} existing node${lockIds.size > 1 ? 's' : ''}`, ms: T.lock() * lockIds.size, detail: 'A new relationship locks the nodes at both ends' })
          ev.push({ type: 'touch', kind: 'lock', target: 'node', ids: [...lockIds], by: 'you' })
        }
        ev.push({ type: 'step', label: `Create ${made.length} node${made.length === 1 ? '' : 's'}, ${madeEdges.length} relationship${madeEdges.length === 1 ? '' : 's'}`, ms: T.heapWrite() * (made.length + madeEdges.length + 1) })
        ev.push({ type: 'data', data: this.snapshot() })
        ev.push({ type: 'touch', kind: 'write', target: 'node', ids: made })
        ev.push({ type: 'touch', kind: 'write', target: 'edge', ids: madeEdges })
        commit()
        ev.push({ type: 'release', target: 'node', ids: [...lockIds] })
        ev.push({ type: 'result', columns: ['nodesCreated', 'relationshipsCreated'], rows: [[made.length, madeEdges.length]] })
        ev.push({ type: 'done', rowsExamined: examined, rowsOut: made.length + madeEdges.length, locks: lockIds.size ? `${lockIds.size} node locks until commit` : 'none' })
        return ev
      }
      if (verb === 'SET') {
        const sm = rest.match(/^(\w+)\.(\w+)\s*=\s*([\s\S]+)$/)
        if (!sm) throw new Error('Use SET n.prop = value')
        const ids = bindings.map(b => { const x = b[sm[1]] as any; if (!x) throw new Error(`Variable \`${sm[1]}\` not defined`); x.n.props[sm[2]] = props(sm[3]); return x.n.id })
        ev.push({ type: 'touch', kind: 'lock', target: 'node', ids, by: 'you' })
        ev.push({ type: 'step', label: `Set ${sm[2]} on ${ids.length} node${ids.length === 1 ? '' : 's'}`, ms: T.heapWrite() * ids.length })
        ev.push({ type: 'data', data: this.snapshot() })
        ev.push({ type: 'touch', kind: 'update', target: 'node', ids })
        commit()
        ev.push({ type: 'result', columns: ['propertiesSet'], rows: [[ids.length]] })
        ev.push({ type: 'done', rowsExamined: examined, rowsOut: ids.length, locks: 'node locks until commit' })
        return ev
      }
      // DELETE / DETACH DELETE
      const v = rest.trim()
      const ids = [...new Set(bindings.map(b => { const x = b[v] as any; if (!x) throw new Error(`Variable \`${v}\` not defined`); return x.n.id }))]
      const rels = this.g.edges.filter(e => ids.includes(e.from) || ids.includes(e.to))
      ev.push({ type: 'touch', kind: 'lock', target: 'node', ids, by: 'you' })
      if (rels.length && verb !== 'DETACH DELETE') {
        ev.push({ type: 'touch', kind: 'read', target: 'edge', ids: rels.map(e => e.id) })
        ev.push({ type: 'step', label: 'Check for relationships', ms: 0.01, detail: `${rels.length} relationship${rels.length === 1 ? '' : 's'} still attached` })
        throw new Error(`Cannot delete node<${ids[0]}>, because it still has relationships. To delete this node, you must first delete its relationships, or use DETACH DELETE.`)
      }
      ev.push({ type: 'touch', kind: 'delete', target: 'node', ids })
      ev.push({ type: 'touch', kind: 'delete', target: 'edge', ids: rels.map(e => e.id) })
      ev.push({ type: 'step', label: `Delete ${ids.length} node${ids.length === 1 ? '' : 's'} and ${rels.length} relationship${rels.length === 1 ? '' : 's'}`, ms: T.heapWrite() * (ids.length + rels.length) })
      this.g.nodes = this.g.nodes.filter(n => !ids.includes(n.id))
      this.g.edges = this.g.edges.filter(e => !rels.includes(e))
      commit()
      ev.push({ type: 'data', data: this.snapshot() })
      ev.push({ type: 'result', columns: ['nodesDeleted', 'relationshipsDeleted'], rows: [[ids.length, rels.length]] })
      ev.push({ type: 'done', rowsExamined: examined, rowsOut: ids.length, locks: 'node locks until commit' })
      return ev
    } catch (e: any) {
      return [...ev, { type: 'error', message: e.message }]
    }
  }

  validate(q: string): Diagnostic[] {
    const out: Diagnostic[] = []
    const lines = q.split('\n')
    lines.forEach((l, i) => {
      for (const m of l.matchAll(/\(\s*\w*\s*:\s*(\w+)/g)) if (!this.labels().includes(m[1])) {
        const col = m.index! + m[0].length - m[1].length + 1, s = closest(m[1], this.labels())
        out.push({ message: `Label ${m[1]} isn't in the graph yet${s ? `. Did you mean ${s}?` : ''}`, line: i + 1, col, endCol: col + m[1].length, severity: 'warning' })
      }
      for (const m of l.matchAll(/\[\s*\w*\s*:\s*(\w+)/g)) if (!this.relTypes().includes(m[1])) {
        const col = m.index! + m[0].length - m[1].length + 1, s = closest(m[1], this.relTypes())
        out.push({ message: `Relationship type ${m[1]} isn't in the graph yet${s ? `. Did you mean ${s}?` : ''}`, line: i + 1, col, endCol: col + m[1].length, severity: 'warning' })
      }
    })
    const bal = (a: string, b: string) => q.split(a).length === q.split(b).length
    if (!bal('(', ')') || !bal('[', ']') || !bal('{', '}')) out.push({ message: 'Unbalanced brackets', line: lines.length, col: 1, endCol: (lines.at(-1) || '').length + 1, severity: 'error' })
    return out
  }
}
