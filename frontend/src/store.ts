import { create } from 'zustand'
import type { EngineData, EngineId, ExecEvent, HlKind, Preset } from './types'
import { IS_LIVE, SANDBOX_ENGINES, api, type Health } from './data/api'

export type Screen = 'learn' | 'sandbox' | 'concurrency' | 'isolation' | 'index' | 'mvcc' | 'durability' | 'cdc' | 'challenges' | 'compare'
export interface Step { label: string; ms: number; detail?: string; state: 'cur' | 'done' }
export interface Metrics { total: number; examined: number; out: number; locks: string; note?: string }
export interface HistoryItem { engine: EngineId; query: string; ms: number; ok: boolean; at: number }

interface State {
  screen: Screen
  engine: EngineId
  theme: 'dark' | 'light'
  palette: Palette
  setPalette(p: Palette): void
  dataset: Record<EngineId, 'seeded' | 'empty'>
  views: Partial<Record<EngineId, EngineData>>
  presets: Partial<Record<EngineId, Preset[]>>
  /** Engine availability. Always 'ok' in mock mode; from /api/engines in live mode. */
  health: Partial<Record<EngineId, Health>>
  /** Why an engine's data or presets failed to load in live mode. */
  healthMsg: Partial<Record<EngineId, string>>
  hl: Record<string, { kind: HlKind; by?: string }>
  steps: Step[]
  result: { columns: string[]; rows: any[][] } | null
  error: string | null
  metrics: Metrics | null
  running: boolean
  speed: number
  history: HistoryItem[]
  queries: Partial<Record<EngineId, string>>
  lastEvents: ExecEvent[]
  lastQuery: string
  runId: number
  setScreen(s: Screen): void
  setEngine(e: EngineId): void
  toggleTheme(): void
  setSpeed(n: number): void
  setQuery(e: EngineId, q: string): void
  refresh(e?: EngineId): Promise<void>
  reset(e: EngineId, mode: 'seeded' | 'empty'): Promise<void>
  /** Live mode: ask the API which engines are up, then load presets and data for each. */
  connect(): Promise<void>
  run(q: string, opts?: { explainOnly?: boolean }): Promise<void>
  replay(events: ExecEvent[], ctx?: { query?: string; engine?: EngineId }): Promise<number>
}

const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
export const hlKey = (target: string, id: string | number) => `${target}|${id}`

export type Palette = 'violet' | 'midnight' | 'graphite' | 'forest' | 'ember' | 'polar'
export const initialPalette = (): Palette => { try { return (localStorage.getItem('dbs-palette') as Palette) || 'violet' } catch { return 'violet' } }
const initialTheme = (() => { try { return (localStorage.getItem('dbs-theme') as 'dark' | 'light') || 'dark' } catch { return 'dark' } })()

export const useStore = create<State>((set, get) => ({
  screen: 'sandbox',
  engine: 'pg',
  theme: initialTheme,
  palette: initialPalette(),
  setPalette: palette => { try { localStorage.setItem('dbs-palette', palette) } catch {} set({ palette }) },
  dataset: { pg: 'seeded', mongo: 'seeded', redis: 'seeded', neo: 'seeded' } as any,
  ...api.initial(),
  healthMsg: {},
  hl: {}, steps: [], result: null, error: null, metrics: null, running: false, speed: 1, history: [], queries: {}, lastEvents: [], lastQuery: '', runId: 0,

  setScreen: screen => set({ screen }),
  setEngine: engine => { if (!get().running) set({ engine, hl: {}, steps: [], result: null, error: null, metrics: null, lastEvents: [], lastQuery: '' }) },
  toggleTheme: () => set(s => { const theme = s.theme === 'dark' ? 'light' : 'dark'; try { localStorage.setItem('dbs-theme', theme) } catch {} return { theme } }),
  setSpeed: speed => set({ speed }),
  setQuery: (e, q) => set(s => ({ queries: { ...s.queries, [e]: q } })),
  async refresh(e) {
    const id = e ?? get().engine
    if (!IS_LIVE) { set(s => ({ views: { ...s.views, [id]: api.mockSnapshot(id)! } })); return }
    if (get().health[id] !== 'ok') return
    try {
      const data = await api.snapshot(id)
      if (data) set(s => ({ views: { ...s.views, [id]: data } }))
    } catch { /* keep the last view */ }
  },
  async reset(e, mode) {
    const clear = { hl: {}, steps: [], result: null, error: null, metrics: null, lastEvents: [], lastQuery: '' }
    if (!IS_LIVE) {
      const data = api.mockReset(e, mode)
      if (!data) return
      set(s => ({ dataset: { ...s.dataset, [e]: mode }, views: { ...s.views, [e]: data }, ...clear }))
      return
    }
    if (get().running) return
    set({ running: true, ...clear })
    try {
      const data = await api.reset(e, mode)
      set(s => ({ dataset: { ...s.dataset, [e]: mode }, views: data ? { ...s.views, [e]: data } : s.views }))
    } catch (err: any) {
      set({ error: `Reset failed: ${err.message}` })
    } finally {
      set({ running: false })
    }
  },
  async connect() {
    if (!IS_LIVE) return
    set(s => ({ health: Object.fromEntries(SANDBOX_ENGINES.map(id => [id, 'loading'])), healthMsg: {}, views: s.views }))
    const health = await api.health()
    set({ health })
    await Promise.all(SANDBOX_ENGINES.filter(id => health[id] === 'ok').map(async id => {
      try {
        const [presets, data] = await Promise.all([api.presets(id), api.snapshot(id)])
        set(s => ({ presets: { ...s.presets, [id]: presets }, views: data ? { ...s.views, [id]: data } : s.views }))
      } catch (err: any) {
        set(s => ({ health: { ...s.health, [id]: 'down' }, healthMsg: { ...s.healthMsg, [id]: err.message } }))
      }
    }))
  },

  async run(q, opts = {}) {
    if (get().running) return
    const engine = get().engine
    const events = await api.execute(engine, q, opts)
    await get().replay(events, { query: q, engine })
  },

  async replay(events, ctx = {}) {
    const runId = get().runId + 1
    set({ running: true, hl: {}, steps: [], result: null, error: null, metrics: null, lastEvents: events, lastQuery: ctx.query ?? '', runId })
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
