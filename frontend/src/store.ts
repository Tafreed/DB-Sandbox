import { create } from 'zustand'
import type { EngineData, EngineId, ExecEvent, HlKind } from './types'
import { api } from './data/api'
import { engines } from './data/engines'

export type Screen = 'learn' | 'sandbox' | 'concurrency' | 'isolation' | 'index' | 'mvcc' | 'durability' | 'cdc' | 'challenges' | 'compare'
export interface Step { label: string; ms: number; detail?: string; state: 'cur' | 'done' }
export interface Metrics { total: number; examined: number; out: number; locks: string; note?: string }
export interface HistoryItem { engine: EngineId; query: string; ms: number; ok: boolean; at: number }

interface State {
  screen: Screen
  engine: EngineId
  theme: 'dark' | 'light'
  dataset: Record<EngineId, 'seeded' | 'empty'>
  views: Partial<Record<EngineId, EngineData>>
  hl: Record<string, { kind: HlKind; by?: string }>
  steps: Step[]
  result: { columns: string[]; rows: any[][] } | null
  error: string | null
  metrics: Metrics | null
  running: boolean
  speed: number
  history: HistoryItem[]
  queries: Partial<Record<EngineId, string>>
  runId: number
  setScreen(s: Screen): void
  setEngine(e: EngineId): void
  toggleTheme(): void
  setSpeed(n: number): void
  setQuery(e: EngineId, q: string): void
  refresh(e?: EngineId): void
  reset(e: EngineId, mode: 'seeded' | 'empty'): void
  run(q: string, opts?: { explainOnly?: boolean }): Promise<void>
  replay(events: ExecEvent[], ctx?: { query?: string; engine?: EngineId }): Promise<number>
}

const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
export const hlKey = (target: string, id: string | number) => `${target}|${id}`

const initialTheme = (() => { try { return (localStorage.getItem('dbs-theme') as 'dark' | 'light') || 'dark' } catch { return 'dark' } })()

export const useStore = create<State>((set, get) => ({
  screen: 'sandbox',
  engine: 'pg',
  theme: initialTheme,
  dataset: { pg: 'seeded', mongo: 'seeded', redis: 'seeded', neo: 'seeded' } as any,
  views: { pg: api.snapshot('pg')!, mongo: api.snapshot('mongo')!, redis: api.snapshot('redis')!, neo: api.snapshot('neo')! },
  hl: {}, steps: [], result: null, error: null, metrics: null, running: false, speed: 1, history: [], queries: {}, runId: 0,

  setScreen: screen => set({ screen }),
  setEngine: engine => { if (!get().running) set({ engine, hl: {}, steps: [], result: null, error: null, metrics: null }) },
  toggleTheme: () => set(s => { const theme = s.theme === 'dark' ? 'light' : 'dark'; try { localStorage.setItem('dbs-theme', theme) } catch {} return { theme } }),
  setSpeed: speed => set({ speed }),
  setQuery: (e, q) => set(s => ({ queries: { ...s.queries, [e]: q } })),
  refresh: e => { const id = e ?? get().engine; set(s => ({ views: { ...s.views, [id]: api.snapshot(id)! } })) },
  reset: (e, mode) => {
    const eng = engines[e] as any
    if (!eng) return
    mode === 'empty' ? eng.empty() : eng.reset()
    set(s => ({ dataset: { ...s.dataset, [e]: mode }, views: { ...s.views, [e]: eng.snapshot() }, hl: {}, steps: [], result: null, error: null, metrics: null }))
  },

  async run(q, opts = {}) {
    if (get().running) return
    const engine = get().engine
    const events = await api.execute(engine, q, opts)
    await get().replay(events, { query: q, engine })
  },

  async replay(events, ctx = {}) {
    const runId = get().runId + 1
    set({ running: true, hl: {}, steps: [], result: null, error: null, metrics: null, runId })
    let total = 0, started = false
    const stepDur = () => Math.max(60, 620 / get().speed)
    const finishCur = () => set(s => ({ steps: s.steps.map(x => (x.state === 'cur' ? { ...x, state: 'done' } : x)) }))
    for (const ev of events) {
      if (get().runId !== runId) return total
      switch (ev.type) {
        case 'step':
          if (started) { await wait(stepDur()); finishCur() }
          started = true
          total += ev.ms
          set(s => ({ steps: [...s.steps, { label: ev.label, ms: ev.ms, detail: ev.detail, state: 'cur' }] }))
          break
        case 'touch':
          set(s => { const hl = { ...s.hl }; ev.ids.forEach(id => (hl[hlKey(ev.target, id)] = { kind: ev.kind, by: ev.by })); return { hl } })
          break
        case 'release':
          set(s => { const hl = { ...s.hl }; ev.ids.forEach(id => { const k = hlKey(ev.target, id); if (hl[k]?.kind === 'lock') hl[k] = { kind: 'update' } }); return { hl } })
          break
        case 'data':
          if (ctx.engine) set(s => ({ views: { ...s.views, [ctx.engine!]: ev.data } }))
          break
        case 'result':
          set({ result: { columns: ev.columns, rows: ev.rows } })
          break
        case 'error':
          if (started) { await wait(stepDur()); finishCur() }
          set({ error: ev.message })
          break
        case 'done':
          set({ metrics: { total, examined: ev.rowsExamined, out: ev.rowsOut, locks: ev.locks, note: ev.note } })
          break
      }
    }
    if (started) { await wait(stepDur()); finishCur() }
    const s = get()
    if (!s.metrics && s.error) set({ metrics: { total, examined: 0, out: 0, locks: 'released on rollback' } })
    if (ctx.query && ctx.engine) set(st => ({ history: [{ engine: ctx.engine!, query: ctx.query!, ms: total, ok: !st.error, at: Date.now() }, ...st.history].slice(0, 30) }))
    set({ running: false })
    return total
  },
}))
