// One interface for the UI. By default it is backed by the in-browser mock engines.
// With VITE_BACKEND=live every call goes to the FastAPI backend (see live.ts),
// which returns the same ExecEvent objects the mock engines produce.
import type { Diagnostic, EngineData, EngineId, ExecEvent, Lang, Preset } from '../types'
import { engines } from './engines'
import { OfflineError, live } from './live'

export const BACKEND_MODE: 'mock' | 'live' = (import.meta.env.VITE_BACKEND as any) === 'live' ? 'live' : 'mock'
export const IS_LIVE = BACKEND_MODE === 'live'

/** The engines the Sandbox can run (the others are previews of later phases). */
export const SANDBOX_ENGINES: EngineId[] = ['pg', 'mongo', 'redis', 'neo', 'ts', 'vec']
export const LANG: Partial<Record<EngineId, Lang>> = { pg: 'sql', mongo: 'mongo', redis: 'redis', neo: 'cypher', ts: 'sql', vec: 'sql' }

/**
 * loading: still asking the API · ok: ready · down: the adapter exists but its database doesn't answer ·
 * missing: the API has no adapter for this engine · offline: the API itself can't be reached.
 */
export type Health = 'loading' | 'ok' | 'down' | 'missing' | 'offline'

const mockSnapshot = (id: EngineId): EngineData | null => engines[id]?.snapshot() ?? null

export const api = {
  /** Synchronous starting state: mock snapshots, or nothing until the API answers. */
  initial() {
    const views: Partial<Record<EngineId, EngineData>> = {}
    const presets: Partial<Record<EngineId, Preset[]>> = {}
    const health: Partial<Record<EngineId, Health>> = {}
    for (const id of SANDBOX_ENGINES) {
      if (IS_LIVE) { health[id] = 'loading'; continue }
      views[id] = mockSnapshot(id)!
      presets[id] = engines[id]!.presets
      health[id] = 'ok'
    }
    return { views, presets, health }
  },

  /** Mock mode answers synchronously, so the store can keep its old synchronous updates. */
  mockSnapshot,
  mockReset(id: EngineId, mode: 'seeded' | 'empty'): EngineData | null {
    const eng = engines[id] as any
    if (!eng) return null
    mode === 'empty' ? eng.empty() : eng.reset()
    return eng.snapshot()
  },

  async health(): Promise<Partial<Record<EngineId, Health>>> {
    const out: Partial<Record<EngineId, Health>> = {}
    if (!IS_LIVE) { SANDBOX_ENGINES.forEach(id => (out[id] = 'ok')); return out }
    try {
      const list = await live.engines()
      for (const id of SANDBOX_ENGINES) {
        const e = list.find(x => x.id === id)
        out[id] = !e ? 'missing' : e.healthy ? 'ok' : 'down'
      }
    } catch {
      SANDBOX_ENGINES.forEach(id => (out[id] = 'offline'))
    }
    return out
  },

  async presets(id: EngineId): Promise<Preset[]> {
    if (!IS_LIVE) return engines[id]?.presets ?? []
    return live.presets(id)
  },

  async snapshot(id: EngineId): Promise<EngineData | null> {
    if (!IS_LIVE) return mockSnapshot(id)
    return live.data(id)
  },

  async execute(id: EngineId, q: string, opts: { explainOnly?: boolean } = {}): Promise<ExecEvent[]> {
    if (IS_LIVE) {
      try {
        return await live.run(id, q, !!opts.explainOnly)
      } catch (e: any) {
        return [{ type: 'error', message: e instanceof OfflineError ? `${e.message} Start it with: cd backend && uv run uvicorn app.main:app --port 8000` : e.message }]
      }
    }
    const e = engines[id]
    if (!e) return [{ type: 'error', message: 'This engine arrives in a later phase.' }]
    return (e as any).execute(q, opts)
  },

  /** Squiggles for the editor. A failed request just means no squiggles. */
  async validate(id: EngineId, q: string, signal?: AbortSignal): Promise<Diagnostic[]> {
    if (!IS_LIVE) return engines[id]?.validate(q) ?? []
    try { return await live.validate(id, q, signal) } catch { return [] }
  },

  async reset(id: EngineId, mode: 'seeded' | 'empty'): Promise<EngineData | null> {
    if (!IS_LIVE) return api.mockReset(id, mode)
    return live.reset(id, mode)
  },
}

/** The docker compose service for each engine (docker-compose.yml; profile "core", or "pgfamily" for ts and vec). */
export const DOCKER_SERVICE: Partial<Record<EngineId, string>> = { pg: 'postgres', mongo: 'mongo', redis: 'redis', neo: 'neo4j', ts: 'pgfamily', vec: 'pgfamily' }
export const DOCKER_PROFILE: Partial<Record<EngineId, string>> = { ts: 'pgfamily', vec: 'pgfamily' }
