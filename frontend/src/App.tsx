import { useEffect, useState } from 'react'
import { useStore, type Screen } from './store'
import { BACKEND_MODE, IS_LIVE } from './data/api'
import { API_URL } from './data/live'
import { Icon } from './ui'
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
const loadCollapsed = () => { try { return localStorage.getItem('dbs-side') === 'collapsed' } catch { return false } }

export function App() {
  const { screen, setScreen, theme, toggleTheme } = useStore()
  const [collapsed, setCollapsed] = useState(loadCollapsed)
  useEffect(() => { document.documentElement.dataset.theme = theme }, [theme])
  useEffect(() => { try { localStorage.setItem('dbs-side', collapsed ? 'collapsed' : 'open') } catch {} }, [collapsed])
  useEffect(() => {
    const f = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key === 'b' && !(e.target as HTMLElement)?.closest?.('.monaco-editor')) { e.preventDefault(); setCollapsed(c => !c) } }
    window.addEventListener('keydown', f)
    return () => window.removeEventListener('keydown', f)
  }, [])
  useEffect(() => { useStore.getState().connect() }, [])
  const cur = all.find(i => i[0] === screen)!
  return (
    <div className={'app' + (collapsed ? ' collapsed' : '')}>
      <nav className="side" aria-label="Main">
        <div className="brand">
          <span className="logo"><Icon n="database" /></span>
          <div className="brand-t"><b>DB Sandbox</b><span>learn by doing</span></div>
          <button className="ghost collapse-btn" onClick={() => setCollapsed(c => !c)} aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} title={`${collapsed ? 'Expand' : 'Collapse'} sidebar (⌘/Ctrl B)`}>
            <Icon n={collapsed ? 'left_panel_open' : 'left_panel_close'} />
          </button>
        </div>
        {NAV.map(g => (
          <div key={g.group} style={{ display: 'contents' }}>
            <div className="navh">{g.group}</div>
            {g.items.map(([id, label, icon]) => (
              <button key={id} className={'nav' + (screen === id ? ' on' : '')} onClick={() => setScreen(id)} aria-current={screen === id ? 'page' : undefined} title={collapsed ? label : undefined} aria-label={label}>
                <Icon n={icon} /><span className="nav-l">{label}</span>
              </button>
            ))}
          </div>
        ))}
        <div className="side-foot">
          <span className="badge" title={IS_LIVE ? `Queries run on real engines through the API at ${API_URL}.` : 'All engines run in your browser. The FastAPI backend replaces this later.'}><span className="dot" /><span className="nav-l">{BACKEND_MODE === 'mock' ? 'mock backend' : 'live backend'}</span></span>
          <button className="ghost" onClick={toggleTheme} style={{ justifyContent: 'flex-start' }} title={theme === 'dark' ? 'Light theme' : 'Dark theme'}><Icon n={theme === 'dark' ? 'light_mode' : 'dark_mode'} /><span className="nav-l">{theme === 'dark' ? 'Light theme' : 'Dark theme'}</span></button>
        </div>
      </nav>
      <main className="app-main">
        <header className="top">
          <div>
            <h1>{cur[1]}</h1>
            <div className="sub">{cur[3]}</div>
          </div>
          <span className="grow" />
          {screen === 'sandbox' && <SandboxTop />}
          {!['sandbox', 'challenges', 'compare', 'learn'].includes(screen) && <span className="badge"><span className="dot" style={{ background: 'var(--mint)' }} />PostgreSQL</span>}
        </header>
        <div className="content">
          {!evalOk && <div className="errbox" style={{ marginBottom: 14, fontFamily: 'var(--sans)', fontSize: 13 }}><Icon n="warning" /><span>This page is open in a viewer that blocks in-page code compilation, so the SQL, MongoDB and Cypher engines can't run here. The concurrency, isolation, index, MVCC and crash labs still work. For everything, run the app locally with <span className="mono">npm run dev</span>.</span></div>}
          {IS_LIVE && !['learn', 'sandbox'].includes(screen) && <div className="note" style={{ marginBottom: 14 }}>This lab still runs on the simulated engine.</div>}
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
      </main>
    </div>
  )
}
