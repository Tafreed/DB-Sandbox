import { useEffect, useRef, useState } from 'react'
import { useStore, type Screen } from './store'
import { applyPalette, monaco } from './editor/monaco'
import { BACKEND_MODE, IS_LIVE } from './data/api'
import { API_URL } from './data/live'
import { Icon, cx } from './ui'
import { DuneLogo, applyThemedFavicon } from './DuneLogo'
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
import { Settings } from './screens/Settings'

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
  { group: 'Practice', items: [['challenges', 'Challenges', 'school', 'Auto-checked tasks with hints'], ['compare', 'Compare engines', 'compare_arrows', 'The same question on four databases']] },
]
const SETTINGS: [Screen, string, string, string] = ['settings', 'Settings', 'settings', 'Choose how DB Sandbox looks and behaves']
const all = [...NAV.flatMap(g => g.items), SETTINGS]
// The in-browser SQL/Mongo/Cypher engines compile code with new Function. Some
// hosts forbid that; say so instead of failing quietly.
const evalOk = (() => { try { return new Function('return 1')() === 1 } catch { return false } })()
const loadCollapsed = () => { try { return localStorage.getItem('dbs-side') === 'collapsed' } catch { return false } }

export function App() {
  const { screen, setScreen, palette, sideAuto } = useStore()
  const [manualCollapsed, setCollapsed] = useState(loadCollapsed)
  // Auto-collapse: icons only until you point at (or tab into) the sidebar; it then opens over the page.
  const [peek, setPeek] = useState(false)
  const peekTimer = useRef<number>()
  const peekSoon = (on: boolean) => { window.clearTimeout(peekTimer.current); peekTimer.current = window.setTimeout(() => setPeek(on), on ? 120 : 220) }
  useEffect(() => () => window.clearTimeout(peekTimer.current), [])
  useEffect(() => { if (!sideAuto) setPeek(false) }, [sideAuto])
  const collapsed = sideAuto ? !peek : manualCollapsed
  useEffect(() => {
    monaco.editor.setTheme(applyPalette(palette)) // sets data-theme/data-palette, then rebuilds the editor theme from the CSS variables
    applyThemedFavicon() // the tab icon follows the theme too
  }, [palette])
  useEffect(() => { try { localStorage.setItem('dbs-side', manualCollapsed ? 'collapsed' : 'open') } catch {} }, [manualCollapsed])
  useEffect(() => {
    const f = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key === 'b' && !useStore.getState().sideAuto && !(e.target as HTMLElement)?.closest?.('.monaco-editor')) { e.preventDefault(); setCollapsed(c => !c) } }
    window.addEventListener('keydown', f)
    return () => window.removeEventListener('keydown', f)
  }, [])
  useEffect(() => { useStore.getState().connect() }, [])
  const cur = all.find(i => i[0] === screen)!
  return (
    <div className={cx(s.app, collapsed && s.collapsed, sideAuto && s.auto, sideAuto && peek && s.peek)}>
      <nav className={s.side} aria-label="Main"
        onMouseEnter={sideAuto ? () => peekSoon(true) : undefined}
        onMouseLeave={sideAuto ? () => peekSoon(false) : undefined}
        onFocus={sideAuto ? () => { window.clearTimeout(peekTimer.current); setPeek(true) } : undefined}
        onBlur={sideAuto ? e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) peekSoon(false) } : undefined}>
        <div className={s.brand}>
          <DuneLogo className={s.logo} />
          <div className={s.brandT}><b>DB Sandbox</b><span>learn by doing</span></div>
          {!sideAuto && <button className={cx('ghost', s.collapseBtn)} onClick={() => setCollapsed(c => !c)} aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} title={`${collapsed ? 'Expand' : 'Collapse'} sidebar (⌘/Ctrl B)`}>
            <Icon n={collapsed ? 'left_panel_open' : 'left_panel_close'} />
          </button>}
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
          <button className={cx(s.nav, screen === 'settings' && 'on')} onClick={() => setScreen('settings')} aria-current={screen === 'settings' ? 'page' : undefined} title={collapsed ? 'Settings' : undefined} aria-label="Settings">
            <Icon n="settings" /><span className={s.navL}>Settings</span>
          </button>
        </div>
      </nav>
      {!sideAuto && <button className={s.sideHandle} onClick={() => setCollapsed(c => !c)} aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} title={`${collapsed ? 'Expand' : 'Collapse'} sidebar (⌘/Ctrl B)`}>
        <Icon n={collapsed ? 'chevron_right' : 'chevron_left'} />
      </button>}
      <main className={s.appMain}>
        <header className={s.top}>
          <div className={s.topInner}>
            <div>
              <h1>{cur[1]}</h1>
              <div className={s.sub}>{cur[3]}</div>
            </div>
            <span className="grow" />
            {screen === 'sandbox' && <SandboxTop />}
            {!['sandbox', 'challenges', 'compare', 'learn', 'settings'].includes(screen) && <span className="badge"><span className="dot mint" />PostgreSQL</span>}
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
            {screen === 'settings' && <Settings />}
          </div>
        </div>
      </main>
    </div>
  )
}
