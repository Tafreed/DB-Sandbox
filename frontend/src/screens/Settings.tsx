import { useState } from 'react'
import { useStore } from '../store'
import { THEMES, themeInfo, type ThemeInfo, type ThemeMode } from '../themes'
import { Icon, Panel, cssVars, cx } from '../ui'
import css from './Settings.module.scss'

type Filter = 'all' | ThemeMode
const FILTERS: [Filter, string][] = [['all', 'All'], ['dark', 'Dark'], ['light', 'Light']]

function ThemeCard({ t, on, pick }: { t: ThemeInfo; on: boolean; pick(): void }) {
  const [bg, panel, accent, green, red] = t.sw
  return (
    <button type="button" className={cx(css.card, on && css.on)} onClick={pick} aria-pressed={on}>
      <span className={css.preview} style={cssVars({ '--bg': bg, '--pn': panel, '--ac': accent, '--gr': green, '--rd': red })} aria-hidden="true">
        <span className={css.side}><i /><i /><i /></span>
        <span className={css.win}>
          <span className={css.bar} />
          <span className={css.code}><i className={css.k} /><i className={css.s} /><i className={css.e} /></span>
        </span>
      </span>
      <span className={css.meta}>
        <span className={css.name}>{t.name}{on && <Icon n="check_circle" size={16} tone="mint" />}</span>
        <span className={css.note}>{t.note}</span>
      </span>
    </button>
  )
}

export function Settings() {
  const { palette, setPalette, sideAuto, setSideAuto } = useStore()
  const [filter, setFilter] = useState<Filter>('all')
  const cur = themeInfo(palette)
  const groups: [ThemeMode, string][] = [['dark', 'Dark themes'], ['light', 'Light themes']]
  return (
    <div className={css.page}>
      <Panel kicker="appearance" title="Theme" pad
        right={<div className="seg" role="group" aria-label="Show themes">{FILTERS.map(([id, label]) => <button key={id} className={filter === id ? 'on' : ''} onClick={() => setFilter(id)}>{label}</button>)}</div>}>
        <p className={cx('muted', css.intro)}>
          Colors the whole app, including the query editor. Your choice is saved in this browser. Current theme: <b>{cur.name}</b> ({cur.mode}).
        </p>
        {groups.filter(([mode]) => filter === 'all' || filter === mode).map(([mode, label]) => (
          <section key={mode} className={css.group}>
            <h3 className={css.groupH}><Icon n={mode === 'dark' ? 'dark_mode' : 'light_mode'} size={16} />{label}</h3>
            <div className={css.grid}>
              {THEMES.filter(t => t.mode === mode).map(t => <ThemeCard key={t.id} t={t} on={t.id === palette} pick={() => setPalette(t.id)} />)}
            </div>
          </section>
        ))}
      </Panel>
      <Panel kicker="layout" title="Sidebar" pad>
        <div className={css.setting}>
          <div className={css.settingText}>
            <b id="side-auto-label">Auto-collapse sidebar</b>
            <span className={css.settingNote}>Shows only icons, and opens over the page while you point at it. Gives the page more room. When it's off, collapse the sidebar yourself with <kbd>⌘/Ctrl</kbd> <kbd>B</kbd>.</span>
          </div>
          <button type="button" role="switch" aria-checked={sideAuto} aria-labelledby="side-auto-label" className={cx(css.switch, sideAuto && css.switchOn)} onClick={() => setSideAuto(!sideAuto)}>
            <span className={css.knob} />
          </button>
        </div>
      </Panel>
    </div>
  )
}
