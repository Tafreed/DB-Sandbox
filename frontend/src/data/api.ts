// One interface for the UI. Today it is backed by the in-browser mock engines.
// When the FastAPI backend exists, VITE_BACKEND=live switches these calls to
// REST + a WebSocket that streams the same ExecutionEvent objects.
import type { Diagnostic, EngineData, EngineId, ExecEvent } from '../types'
import { engines } from './engines'

export const BACKEND_MODE: 'mock' | 'live' = (import.meta.env.VITE_BACKEND as any) === 'live' ? 'live' : 'mock'

export const api = {
  snapshot(id: EngineId): EngineData | null {
    return engines[id]?.snapshot() ?? null
  },
  async execute(id: EngineId, q: string, opts: { explainOnly?: boolean } = {}): Promise<ExecEvent[]> {
    const e = engines[id]
    if (!e) return [{ type: 'error', message: 'This engine arrives in a later phase.' }]
    return (e as any).execute(q, opts)
  },
  validate(id: EngineId, q: string): Diagnostic[] {
    return engines[id]?.validate(q) ?? []
  },
  reset(id: EngineId) {
    engines[id]?.reset()
  },
}
