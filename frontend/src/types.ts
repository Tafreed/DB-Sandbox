export type EngineId = 'pg' | 'mongo' | 'redis' | 'neo' | 'cass' | 'ts' | 'vec' | 'es' | 'crdb' | 'gis'
export type Lang = 'sql' | 'mongo' | 'redis' | 'cypher'
export type HlKind = 'scan' | 'read' | 'write' | 'update' | 'delete' | 'lock'
export type Id = string | number

export interface Column { name: string; type: string; pk?: boolean; fk?: string; indexed?: string; note?: string }
export interface TableData { name: string; columns: Column[]; rows: Record<string, any>[]; indexes: { name: string; column: string }[] }
export interface NodeData { id: string; label: string; props: Record<string, any>; x: number; y: number }
export interface EdgeData { id: string; type: string; from: string; to: string }
export interface KeyData { key: string; type: string; value: any; ttl: number | null }

/** A time-series hypertable's chunks and its readings, for the interactive chunk diagram. */
export interface ChunkInfo { name: string; from: string; to: string; rows: number; compressed: boolean }
export interface ChunksViz { kind: 'chunks'; table: string; timeColumn: string; seriesColumn: string; valueColumn: string; chunks: ChunkInfo[]; series: { id: Id; ts: string; key: string; value: number }[]; scanned?: string[] }
/** Embeddings of one vector column, for the 3D view. query/nearest come from the last similarity search. */
export interface VectorsViz { kind: 'vectors'; table: string; column: string; dims: number; points: { id: Id; label: string; vec: number[] }[]; query?: number[]; nearest?: Id[] }
export type Viz = ChunksViz | VectorsViz

export type EngineData =
  | { kind: 'tables'; tables: TableData[]; viz?: Viz }
  | { kind: 'docs'; collections: { name: string; docs: any[]; indexes: string[] }[] }
  | { kind: 'kv'; keys: KeyData[] }
  | { kind: 'graph'; nodes: NodeData[]; edges: EdgeData[] }

export type ExecEvent =
  | { type: 'step'; label: string; ms: number; detail?: string }
  | { type: 'touch'; kind: HlKind; target: string; ids: Id[]; by?: string }
  | { type: 'release'; target: string; ids: Id[] }
  | { type: 'data'; data: EngineData }
  | { type: 'result'; columns: string[]; rows: any[][]; message?: string }
  | { type: 'error'; message: string }
  | { type: 'done'; rowsExamined: number; rowsOut: number; locks: string; note?: string }

export interface Diagnostic { message: string; line: number; col: number; endCol: number; severity: 'error' | 'warning' }

export interface Preset { name: string; query: string; blurb: string }

export interface MockEngine {
  id: EngineId
  lang: Lang
  label: string
  snapshot(): EngineData
  execute(q: string): ExecEvent[]
  validate(q: string): Diagnostic[]
  reset(): void
  presets: Preset[]
}
