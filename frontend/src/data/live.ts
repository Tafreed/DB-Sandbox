// Fetch client for the FastAPI backend (backend/app/main.py).
// Used when the app is started with VITE_BACKEND=live.
import type { Diagnostic, EngineData, EngineId, ExecEvent, Lang, Preset } from '../types'

export const API_URL: string = ((import.meta.env.VITE_API_URL as string | undefined) || 'http://localhost:8000').replace(/\/+$/, '')
/** The sandbox this browser uses. Each sandbox is isolated on the server (schema, database, key prefix, label namespace). */
export const SANDBOX: string = (import.meta.env.VITE_SANDBOX as string | undefined) || 'default'

export interface LiveEngine { id: EngineId; label: string; lang: Lang; healthy: boolean }

export type LiveTxName = 'T1' | 'T2'
export type LiveIsolationLevel = 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE'
export interface LiveTxSide {
  name: LiveTxName
  status: 'idle' | 'active' | 'waiting' | 'committed' | 'aborted'
  xid: number | string | null
  level: LiveIsolationLevel
  pid?: number
  pending?: string | null
  waitingOn?: LiveTxName | null
  error?: string | null
}
export interface LiveLabTable { name: string; pk: string; columns: string[]; rows: Record<string, any>[] }
export interface LiveRowLock { table: string; key: string | number; tx: LiveTxName | null; mode: string }
export interface LiveLabState {
  id: string
  schema: string
  tx: { T1: LiveTxSide; T2: LiveTxSide }
  log: any[]
  tables: LiveLabTable[]
  locks: LiveRowLock[]
  expiresInS: number
}
export interface LiveMatrixResult {
  levels: LiveIsolationLevel[]
  anomalies: { name: string; what: string; steps: [LiveTxName, string][] }[]
  matrix: Record<string, Record<string, 'allowed' | 'prevented'>>
  cells: { level: LiveIsolationLevel; anomaly: string; allowed: boolean; log: any[] }[]
}

/** The API answered with an error status. */
export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message) }
}
/** The API could not be reached at all (not started, wrong URL, CORS). */
export class OfflineError extends Error {}

async function req<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const { json, ...rest } = init ?? {}
  let res: Response
  try {
    res = await fetch(API_URL + path, {
      ...rest,
      headers: json !== undefined ? { 'Content-Type': 'application/json', ...(rest.headers ?? {}) } : rest.headers,
      body: json !== undefined ? JSON.stringify(json) : rest.body,
    })
  } catch {
    throw new OfflineError(`Can't reach the API at ${API_URL}.`)
  }
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`
    try {
      const body = await res.json()
      if (typeof body?.detail === 'string') msg = body.detail
      else if (Array.isArray(body?.detail)) msg = body.detail.map((d: any) => d.msg).join('; ')
    } catch { /* not JSON */ }
    throw new ApiError(res.status, msg)
  }
  return res.json() as Promise<T>
}

const sb = (id: EngineId) => `/api/sandboxes/${id}/${SANDBOX}`

export const live = {
  engines: () => req<LiveEngine[]>('/api/engines'),
  presets: (id: EngineId) => req<Preset[]>(`/api/engines/${id}/presets`),
  run: (id: EngineId, query: string, explainOnly = false) => req<ExecEvent[]>(`${sb(id)}/run`, { method: 'POST', json: { query, explainOnly } }),
  validate: (id: EngineId, query: string, signal?: AbortSignal) => req<Diagnostic[]>(`${sb(id)}/validate`, { method: 'POST', json: { query }, signal }),
  reset: (id: EngineId, mode: 'seeded' | 'empty') => req<EngineData>(`${sb(id)}/reset`, { method: 'POST', json: { mode } }),
  data: (id: EngineId) => req<EngineData>(`${sb(id)}/data`),
  concurrency: {
    createLab: () => req<LiveLabState>('/api/concurrency/labs', { method: 'POST' }),
    getLab: (id: string) => req<LiveLabState>(`/api/concurrency/labs/${id}`),
    runLab: (id: string, tx: LiveTxName, stmt: string) => req<{ step: any; state: LiveLabState }>(`/api/concurrency/labs/${id}/run`, { method: 'POST', json: { tx, stmt } }),
    resetLab: (id: string) => req<LiveLabState>(`/api/concurrency/labs/${id}/reset`, { method: 'POST' }),
    deleteLab: (id: string) => req<{ deleted: string }>(`/api/concurrency/labs/${id}`, { method: 'DELETE' }),
    isolationMatrix: (body: { level?: string; anomaly?: string } = {}) => req<LiveMatrixResult>('/api/concurrency/isolation-matrix', { method: 'POST', json: body }),
  },
  indexLab: {
    setup: (rows: number, force = false) => req<{ rows: number; indexes: string[]; buildMs: number; insertCostMs: number }>('/api/index-lab/setup', { method: 'POST', json: { rows, force } }),
    toggleIndex: (column: string, action: 'create' | 'drop') => req<{ indexes: string[]; actionMs: number; insertCostMs: number }>('/api/index-lab/index', { method: 'POST', json: { column, action } }),
    explain: (queryId: string) => req<{ ms: number; planMs: number; plan: string; scanKind: 'seq' | 'index' | 'bitmap'; examined: number; rowsOut: number; indexes: string[] }>('/api/index-lab/explain', { method: 'POST', json: { queryId } }),
  },
  mvcc: {
    state: () => req<any>('/api/mvcc/state'),
    act: (action: string) => req<any>('/api/mvcc/act', { method: 'POST', json: { action } }),
    reset: () => req<any>('/api/mvcc/reset', { method: 'POST' }),
  },
  durability: {
    state: () => req<any>('/api/durability/state'),
    act: (action: string, sync?: boolean) => req<any>('/api/durability/act', { method: 'POST', json: { action, sync } }),
    reset: () => req<any>('/api/durability/reset', { method: 'POST' }),
  },
  tutor: {
    status: () => req<{ available: boolean; model: string; reason: string | null }>('/api/tutor/status'),
    explain: (body: { engine: EngineId; query: string; task?: string; challengeTitle?: string; reference?: string; check?: string; events: ExecEvent[]; mode?: 'explain' | 'hint' }) =>
      req<{ text: string; model: string }>('/api/tutor/explain', { method: 'POST', json: body }),
  },
  cdc: {
    state: () => req<any>('/api/cdc/state'),
    run: (sql: string, rollback = false) => req<any>('/api/cdc/run', { method: 'POST', json: { sql, rollback } }),
    poll: (mode: 'native' | 'debezium', connectorRunning: boolean, consumerRunning: boolean, replay = false) =>
      req<any>('/api/cdc/poll', { method: 'POST', json: { mode, connectorRunning, consumerRunning, replay } }),
    reset: () => req<any>('/api/cdc/reset', { method: 'POST' }),
  },
}
