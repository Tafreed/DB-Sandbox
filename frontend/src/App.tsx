import { useEffect, useRef, useState } from 'react'
import { useStore, type Palette, type Screen } from './store'
import { applyPalette, monaco } from './editor/monaco'
import { BACKEND_MODE, IS_LIVE } from './data/api'
import { API_URL } from './data/live'
import { Icon, cx, cssVars } from './ui'
import s from './App.module.scss'
import { Sandbox, SandboxTop } from './screens/Sandbox'
import { Concurrency } from './screens/Concurrency'
import { Isolation } from './screens/Isolation'
import { IndexLab } from './screens/IndexLab'
import { Mvcc } from './screens/Mvcc'
import { Durability } from './screens/Durability'
import { Cdc } from './screens/Cdc'
import { Challenges } from './screens/Challenges'
import { Compare } from './screens/Compare'
import { Learn } from './screens/Learn'

const NAV: { group: string; items: [Screen, string, string, string][] }[] = [
  { group: 'Learn', items: [['learn', 'Learn', 'play_circle', 'Videos and example queries for every database type and query language']] },
  { group: 'Workspace', items: [['sandbox', 'Sandbox', 'database', 'Run queries on real engines and watch them execute']] },
  {
    group: 'Labs', items: [
      ['concurrency', 'Concurrency', 'sync_alt', 'Two transactions, row locks, waits and deadlocks'],
      ['isolation', 'Isolation levels', 'shield', 'Which anomalies each isolation level allows'],
      ['index', 'Index lab', 'bolt', 'Make a slow query fast, and see when indexes are skipped'],
      ['mvcc', 'MVCC internals', 'layers', 'Row versions, xmin/xmax, dead tuples and VACUUM'],
      ['durability', 'Crash and recovery', 'power', 'WAL, checkpoints and what survives a crash'],
      ['cdc', 'Change data capture', 'conversion_path', 'Stream committed changes to other systems'],
    ],
  },
  { group: 'Practice', items: [['challenges', 'Challenges', 'school', 'Auto-checked tasks with hints and a tutor'], ['compare', 'Compare engines', 'compare_arrows', 'The same question on four databases']] },
]
const all = NAV.flatMap(g => g.items)
// The in-browser SQL/Mongo/Cypher engines compile code with new Function. Some
// hosts forbid that; say so instead of failing quietly.
const evalOk = (() => { try { return new Function('return 1')() === 1 } catch { return false } })()
const PALETTES: { id: Palette; name: string; note: string; sw: string[] }[] = [
  { id: 'violet', name: 'Violet night', note: 'The video look: deep plum, lilac', sw: ['#1b0d25', '#a76aff', '#c19bff', '#49c5aa', '#ff735c'] },
  { id: 'midnight', name: 'Midnight', note: 'Navy and electric blue', sw: ['#0e1a30', '#4c8dff', '#8fb8ff', '#38d1b0', '#ff7b6b'] },
  { id: 'graphite', name: 'Graphite', note: 'Neutral charcoal, amber accent', sw: ['#17171a', '#e0981a', '#f5b544', '#4cc38a', '#ff6b5b'] },
  { id: 'forest', name: 'Forest terminal', note: 'Deep green, mint accent', sw: ['#0c2218', '#1fbf86', '#6ee7b7', '#5eead4', '#ff7a66'] },
  { id: 'ember', name: 'Ember', note: 'Warm brown-black, orange', sw: ['#23120c', '#ff7a45', '#ffb38a', '#59c9a5', '#ff5f6d'] },
  { id: 'polar', name: 'Polar', note: 'Soft slate, frosty blue', sw: ['#262c37', '#5e81ac', '#88c0d0', '#a3be8c', '#d0707a'] },
]

function PalettePicker({ collapsed }: { collapsed: boolean }) {
  const { palette, setPalette, theme } = useStore()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const f = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', f)
    return () => document.removeEventListener('mousedown', f)
  }, [])
  const cur = PALETTES.find(p => p.id === palette) ?? PALETTES[0]
  return (
    <div className={s.palWrap} ref={ref}>
      <button className={cx('ghost', s.footBtn)} onClick={() => setOpen(o => !o)} title="Color palette" aria-expanded={open}>
        <Icon n="palette" /><span className={s.navL}>{cur.name}</span>
      </button>
      {open && (
        <div className={s.palPop} role="listbox" aria-label="Color palette">
          {theme === 'light' && <div className={s.palHint}>Palettes apply to the dark theme.</div>}
          {PALETTES.map(p => (
            <button key={p.id} role="option" aria-selected={p.id === palette} className={cx(s.palItem, p.id === palette && 'on')} onClick={() => setPalette(p.id)}>
              <span className={s.palSw}>{p.sw.map(c => <i key={c} style={cssVars({ '--sw': c })} />)}</span>
              <span className={s.palText}><b>{p.name}</b><small>{p.note}</small></span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

const loadCollapsed = () => { try { return localStorage.getItem('dbs-side') === 'collapsed' } catch { return false } }

export function App() {
  const { screen, setScreen, theme, toggleTheme, palette } = useStore()
  const [collapsed, setCollapsed] = useState(loadCollapsed)
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    const name = applyPalette(palette) // re-read the CSS variables for the editor theme
    monaco.editor.setTheme(theme === 'dark' ? name : 'dbs-light')
  }, [theme, palette])
  useEffect(() => { try { localStorage.setItem('dbs-side', collapsed ? 'collapsed' : 'open') } catch {} }, [collapsed])
  useEffect(() => {
    const f = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key === 'b' && !(e.target as HTMLElement)?.closest?.('.monaco-editor')) { e.preventDefault(); setCollapsed(c => !c) } }
    window.addEventListener('keydown', f)
    return () => window.removeEventListener('keydown', f)
  }, [])
  useEffect(() => { useStore.getState().connect() }, [])
  const cur = all.find(i => i[0] === screen)!
  return (
    <div className={cx(s.app, collapsed && s.collapsed)}>
      <nav className={s.side} aria-label="Main">
        <div className={s.brand}>
          <span className={s.logo}><Icon n="database" /></span>
          <div className={s.brandT}><b>DB Sandbox</b><span>learn by doing</span></div>
          <button className={cx('ghost', s.collapseBtn)} onClick={() => setCollapsed(c => !c)} aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} title={`${collapsed ? 'Expand' : 'Collapse'} sidebar (⌘/Ctrl B)`}>
            <Icon n={collapsed ? 'left_panel_open' : 'left_panel_close'} />
          </button>
        </div>
        {NAV.map(g => (
          <div key={g.group} className={s.navGroup}>
            <div className={s.navh}>{g.group}</div>
            {g.items.map(([id, label, icon]) => (
              <button key={id} className={cx(s.nav, screen === id && 'on')} onClick={() => setScreen(id)} aria-current={screen === id ? 'page' : undefined} title={collapsed ? label : undefined} aria-label={label}>
                <Icon n={icon} /><span className={s.navL}>{label}</span>
              </button>
            ))}
          </div>
        ))}
        <div className={s.sideFoot}>
          <span className="badge" title={IS_LIVE ? `Queries run on real engines through the API at ${API_URL}.` : 'All engines run in your browser. The FastAPI backend replaces this later.'}><span className="dot" /><span className={s.navL}>{BACKEND_MODE === 'mock' ? 'mock backend' : 'live backend'}</span></span>
          <PalettePicker collapsed={collapsed} />
          <button className={cx('ghost', s.footBtn)} onClick={toggleTheme} title={theme === 'dark' ? 'Light theme' : 'Dark theme'}><Icon n={theme === 'dark' ? 'light_mode' : 'dark_mode'} /><span className={s.navL}>{theme === 'dark' ? 'Light theme' : 'Dark theme'}</span></button>
        </div>
      </nav>
      <button className={s.sideHandle} onClick={() => setCollapsed(c => !c)} aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} title={`${collapsed ? 'Expand' : 'Collapse'} sidebar (⌘/Ctrl B)`}>
        <Icon n={collapsed ? 'chevron_right' : 'chevron_left'} />
      </button>
      <main className={s.appMain}>
        <header className={s.top}>
          <div className={s.topInner}>
            <div>
              <h1>{cur[1]}</h1>
              <div className={s.sub}>{cur[3]}</div>
            </div>
            <span className="grow" />
            {screen === 'sandbox' && <SandboxTop />}
            {!['sandbox', 'challenges', 'compare', 'learn'].includes(screen) && <span className="badge"><span className="dot mint" />PostgreSQL</span>}
          </div>
        </header>
        <div className={s.content}>
          <div className={s.pageWrap}>
            {!evalOk && <div className={cx('errbox', s.evalWarn)}><Icon n="warning" /><span>This page is open in a viewer that blocks in-page code compilation, so the SQL, MongoDB and Cypher engines can't run here. The concurrency, isolation, index, MVCC and crash labs still work. For everything, run the app locally with <span className="mono">npm run dev</span>.</span></div>}
            {screen === 'learn' && <Learn />}
            {screen === 'sandbox' && <Sandbox />}
            {screen === 'concurrency' && <Concurrency />}
            {screen === 'isolation' && <Isolation />}
            {screen === 'index' && <IndexLab />}
            {screen === 'mvcc' && <Mvcc />}
            {screen === 'durability' && <Durability />}
            {screen === 'cdc' && <Cdc />}
            {screen === 'challenges' && <Challenges />}
            {screen === 'compare' && <Compare />}
          </div>
        </div>
      </main>
    </div>
  )
}
