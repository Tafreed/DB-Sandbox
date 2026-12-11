// What the editor knows about each engine's data, built from the EngineData snapshot
// in the store. The store holds mock snapshots in mock mode and API snapshots in live
// mode, so completions and hovers work the same in both.
import type { Column, EdgeData, EngineData, EngineId, KeyData, NodeData } from '../types'
import { useStore } from '../store'

export interface SqlTable { columns: Column[]; indexes: { name: string; column: string }[]; rows: number }
export interface MongoColl { docs: any[]; indexes: string[] }
export interface Graph { g: { nodes: NodeData[]; edges: EdgeData[] }; labels(): string[]; relTypes(): string[]; propKeys(): string[] }

const cache = new WeakMap<EngineData, unknown>()
function derive<K extends EngineData['kind'], T>(id: EngineId, kind: K, build: (d: Extract<EngineData, { kind: K }>) => T, empty: T): T {
  const d = useStore.getState().views[id]
  if (!d || d.kind !== kind) return empty
  if (!cache.has(d)) cache.set(d, build(d as Extract<EngineData, { kind: K }>))
  return cache.get(d) as T
}

/** The SQL engine the editor is serving: the selected engine if it speaks SQL, else plain Postgres. */
const SQL_ENGINES: EngineId[] = ['pg', 'ts', 'vec']
const sqlEngine = (): EngineId => { const e = useStore.getState().engine; return SQL_ENGINES.includes(e) ? e : 'pg' }

/** Tables with columns, pk/fk flags and indexes, from {kind:'tables'}. */
export const sqlTables = () => derive(sqlEngine(), 'tables', d => {
  const out: Record<string, SqlTable> = {}
  for (const t of d.tables) {
    const indexes = t.indexes?.length ? t.indexes : t.columns.filter(c => c.indexed).map(c => ({ name: c.indexed!, column: c.name }))
    out[t.name] = { columns: t.columns, indexes, rows: t.rows.length }
  }
  return out
}, {} as Record<string, SqlTable>)

/** Collections with their documents (for field paths) and indexed fields, from {kind:'docs'}. */
export const mongoColls = () => derive('mongo', 'docs', d => Object.fromEntries(d.collections.map(c => [c.name, { docs: c.docs, indexes: c.indexes ?? [] }])) as Record<string, MongoColl>, {} as Record<string, MongoColl>)

/** Keys with type and TTL, from {kind:'kv'}. */
export const redisKeys = () => derive('redis', 'kv', d => d.keys, [] as KeyData[])

const graphOf = (nodes: NodeData[], edges: EdgeData[]): Graph => {
  const labels = [...new Set(nodes.map(n => n.label))]
  const rels = [...new Set(edges.map(e => e.type))]
  const props = [...new Set(nodes.flatMap(n => Object.keys(n.props ?? {})))]
  return { g: { nodes, edges }, labels: () => labels, relTypes: () => rels, propKeys: () => props }
}
const EMPTY_GRAPH = graphOf([], [])
/** Labels, relationship types and property keys, from {kind:'graph'}. */
export const graph = () => derive('neo', 'graph', d => graphOf(d.nodes, d.edges), EMPTY_GRAPH)
