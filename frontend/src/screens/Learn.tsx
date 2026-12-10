import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store'
import { info } from '../data/engines'
import { EXTRA_CLIPS, KIND_LABEL, LANG_VIDEOS, LANGS, TYPE_CHAPTERS, TYPES, langOf, type Example, type Lang, type QueryKind } from '../learn/content'
import { VideoPlayer, VideoPlaceholder } from '../learn/VideoPlayer'
import { monaco, setupMonaco } from '../editor/monaco'
import { Icon, Panel, Tabs } from '../ui'
import type { EngineId } from '../types'

setupMonaco()

type Pick = { tab: 'types'; id: EngineId | 'intro' | 'choose' } | { tab: 'langs'; id: string }

function Code({ code, lang }: { code: string; lang: string }) {
  const ref = useRef<HTMLPreElement>(null)
  useEffect(() => {
    let live = true
    monaco.editor.colorize(code, lang, { tabSize: 2 }).then(html => { if (live && ref.current) ref.current.innerHTML = html })
    return () => { live = false }
  }, [code, lang])
  return <pre ref={ref} className="plan code">{code}</pre>
}

function tryIt(engine: EngineId, code: string) {
  const s = useStore.getState()
  s.setEngine(engine)
  s.setQuery(engine, code)
  s.setScreen('sandbox')
  let tries = 0
  const go = () => {
    const st = useStore.getState()
    const h = st.health[engine]
    if (h === 'ok') st.run(code)
    else if (h === 'loading' && tries++ < 40) setTimeout(go, 250)
  }
  setTimeout(go, 350)
}

function ExampleCard({ x, lang }: { x: Example; lang: Lang }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="excard">
      <div className="row" style={{ marginBottom: 10 }}>
        <span className="tpill">{KIND_LABEL[x.kind]}</span>
        <b style={{ fontSize: 14.5 }}>{x.title}</b>
      </div>
      <Code code={x.code} lang={lang.highlight} />
      <p className="muted" style={{ fontSize: 14, margin: '10px 0 14px', flex: 1 }}>{x.explain}</p>
      <div className="row">
        {x.runnable
          ? <button className="primary" onClick={() => tryIt(lang.engine, x.code)}><Icon n="play_arrow" />Run in sandbox</button>
          : <span className="faint" style={{ fontSize: 12.5 }}><Icon n="schedule" style={{ fontSize: 15 }} /> {info(lang.engine).mvp ? 'Runs once the real backend is connected' : `Runnable when ${info(lang.engine).engine} arrives (${info(lang.engine).phase})`}</span>}
        <button className="ghost" onClick={() => { navigator.clipboard?.writeText(x.code).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1200) }).catch(() => {}) }}><Icon n={copied ? 'check' : 'content_copy'} />{copied ? 'Copied' : 'Copy'}</button>
      </div>
    </div>
  )
}

function TypeView({ id, go }: { id: EngineId | 'intro' | 'choose'; go(p: Pick): void }) {
  const [sub, setSub] = useState<'video' | 'guide'>('video')
  useEffect(() => { setSub('video') }, [id])

  if (id === 'intro' || id === 'choose') {
    const c = EXTRA_CLIPS[id]
    return (
      <Panel kicker="database types" title={c.title} pad>
        <VideoPlayer src={c.clip} poster={c.poster} title={c.title} />
        <p className="muted" style={{ marginBottom: 0, marginTop: 14 }}>{id === 'intro' ? 'The ten database types at a glance. Pick one on the left to watch its own clip.' : 'A recap of which type fits which workload.'}</p>
      </Panel>
    )
  }
  const t = TYPES.find(x => x.id === id)!
  const l = langOf(t.lang)
  const e = info(t.id)
  return (
    <div className="stack">
      <Tabs
        value={sub}
        onChange={setSub}
        items={[
          { id: 'video', label: 'Watch video', icon: 'play_circle' },
          { id: 'guide', label: 'How it works & use cases', icon: 'menu_book' },
        ]}
        right={
          <div className="row">
            <button className="primary" onClick={() => go({ tab: 'langs', id: l.id })}><Icon n="code" />Learn {l.short}</button>
            {e.mvp && <button onClick={() => { useStore.getState().setEngine(t.id); useStore.getState().setScreen('sandbox') }}><Icon n="database" />Open in sandbox</button>}
          </div>
        }
      />

      {sub === 'video' ? (
        <Panel kicker={`database type · ${e.engine}`} title={`${t.type}: ${t.tagline}`} pad>
          <VideoPlayer src={t.clip} poster={t.poster} chapters={TYPE_CHAPTERS} title={`${t.type} databases`} />
          <p className="muted" style={{ margin: '14px 0 0', fontSize: 14.5 }}>{t.what}</p>
        </Panel>
      ) : (
        <div className="lab2">
          <Panel kicker="at a glance" title="How it works">
            <p style={{ marginTop: 0, fontSize: 15, lineHeight: 1.65 }}>{t.what}</p>
            <div className="metrics">
              <div className="metric"><div className="l">Data shape</div><div className="v small"><b>{t.shape}</b></div></div>
              <div className="metric"><div className="l">Query with</div><div className="v small"><b>{t.queryWith}</b></div></div>
              <div className="metric"><div className="l">Strength</div><div className="v small"><b>{t.strength}</b></div></div>
              <div className="metric"><div className="l">Trade-off</div><div className="v small"><b>{t.tradeoff}</b></div></div>
            </div>
          </Panel>
          <Panel kicker="when to use it" title="Good for">
            <ul className="goodfor">{t.useFor.map(u => <li key={u}><Icon n="check_circle" style={{ color: 'var(--mint)', fontSize: 18 }} />{u}</li>)}</ul>
            <div className="row" style={{ gap: 8, fontSize: 14, marginTop: 12, alignItems: 'flex-start' }}><Icon n="block" style={{ color: 'var(--coral)', fontSize: 18 }} /><span className="muted">Avoid for: {t.avoid}</span></div>
            <div className="faint mono" style={{ fontSize: 12.5, marginTop: 14 }}>Examples: {t.engines}</div>
          </Panel>
        </div>
      )}
    </div>
  )
}

function LangView({ id, go }: { id: string; go(p: Pick): void }) {
  const l = langOf(id)
  const t = TYPES.find(x => x.lang === id)!
  const vid = LANG_VIDEOS[id]
  const kinds = [...new Set(l.examples.map(x => x.kind))] as QueryKind[]
  const [sub, setSub] = useState<'examples' | 'overview'>('examples')
  const [filter, setFilter] = useState<QueryKind | 'all'>('all')

  useEffect(() => { setFilter('all'); setSub('examples') }, [id])

  const shownExamples = filter === 'all' ? l.examples : l.examples.filter(x => x.kind === filter)

  return (
    <div className="stack">
      <Tabs
        value={sub}
        onChange={setSub}
        items={[
          { id: 'examples', label: 'Interactive examples', icon: 'code', badge: l.examples.length },
          { id: 'overview', label: 'Overview & video', icon: 'lightbulb' },
        ]}
        right={
          <button className="ghost" onClick={() => go({ tab: 'types', id: t.id })}>
            <Icon n="arrow_back" />About {t.type.toLowerCase()} databases
          </button>
        }
      />

      {sub === 'examples' ? (
        <Panel
          kicker={`query language · ${info(l.engine).engine}`}
          title={`${l.name} examples`}
          right={
            <div className="row" style={{ gap: 6 }}>
              <button className={'chip' + (filter === 'all' ? ' on' : '')} onClick={() => setFilter('all')}>All ({l.examples.length})</button>
              {kinds.map(k => (
                <button key={k} className={'chip' + (filter === k ? ' on' : '')} onClick={() => setFilter(k)}>
                  {KIND_LABEL[k]}
                </button>
              ))}
            </div>
          }
        >
          <p className="muted" style={{ marginTop: 0, marginBottom: 16 }}>{l.summary}</p>
          <div className="exgrid">
            {shownExamples.map(x => <ExampleCard key={x.title} x={x} lang={l} />)}
          </div>
        </Panel>
      ) : (
        <div className="stack">
          <div className="lab2">
            <Panel kicker="how it reads" title="The core idea">
              <p style={{ marginTop: 0, fontSize: 15, lineHeight: 1.65 }}>{l.summary}</p>
              <div className="note">{l.style}</div>
            </Panel>
            <Panel kicker="key ideas" title="Remember these">
              <ul className="goodfor">{l.ideas.map(u => <li key={u}><Icon n="lightbulb" style={{ color: 'var(--gold)', fontSize: 18 }} />{u}</li>)}</ul>
            </Panel>
          </div>
          <Panel kicker={`video · ${info(l.engine).engine}`} title={l.name} pad>
            {vid
              ? <VideoPlayer src={vid.src} poster={vid.poster} chapters={vid.chapters} title={`${l.name} explained`} />
              : <VideoPlaceholder title={`${l.name}, query by query`} chapters={kinds.map(k => KIND_LABEL[k])} />}
          </Panel>
        </div>
      )}
    </div>
  )
}

export function Learn() {
  const [pick, setPick] = useState<Pick>({ tab: 'types', id: 'pg' })
  const setTab = (tab: 'types' | 'langs') => {
    if (tab === pick.tab) return
    if (tab === 'langs') {
      const t = TYPES.find(x => x.id === pick.id) ?? TYPES[0]
      setPick({ tab: 'langs', id: t.lang })
    } else {
      const t = TYPES.find(x => x.lang === pick.id) ?? TYPES[0]
      setPick({ tab: 'types', id: t.id })
    }
  }
  return (
    <div className="stack">
      <div className="row">
        <div className="seg big" role="tablist">
          <button role="tab" aria-selected={pick.tab === 'types'} className={pick.tab === 'types' ? 'on' : ''} onClick={() => setTab('types')}>
            <Icon n="category" />Database types (10)
          </button>
          <button role="tab" aria-selected={pick.tab === 'langs'} className={pick.tab === 'langs' ? 'on' : ''} onClick={() => setTab('langs')}>
            <Icon n="code" />Query languages (10)
          </button>
        </div>
        <span className="muted" style={{ fontSize: 13.5 }}>
          {pick.tab === 'types' ? 'Watch a short clip, then explore use cases and trade-offs.' : 'Pick a language and filter by query type — click Run in sandbox to watch it execute.'}
        </span>
      </div>
      <div className="learn">
        <Panel pad={false}>
          <div className="learn-list">
            {pick.tab === 'types' ? (
              <>
                <button className={pick.id === 'intro' ? 'on' : ''} onClick={() => setPick({ tab: 'types', id: 'intro' })}>
                  <Icon n="movie" style={{ color: 'var(--lilac)' }} />
                  <span><b>All 10 in five minutes</b><small>Full overview</small></span>
                </button>
                {TYPES.map(t => (
                  <button key={t.id} className={pick.id === t.id ? 'on' : ''} onClick={() => setPick({ tab: 'types', id: t.id })}>
                    <span className="dot" style={{ background: info(t.id).color, flex: 'none' }} />
                    <span><b>{t.type}</b><small>{t.engines}</small></span>
                  </button>
                ))}
                <button className={pick.id === 'choose' ? 'on' : ''} onClick={() => setPick({ tab: 'types', id: 'choose' })}>
                  <Icon n="explore" style={{ color: 'var(--mint)' }} />
                  <span><b>How to choose</b><small>Recap</small></span>
                </button>
              </>
            ) : (
              LANGS.map(l => {
                const e = info(l.engine)
                return (
                  <button key={l.id} className={pick.id === l.id ? 'on' : ''} onClick={() => setPick({ tab: 'langs', id: l.id })}>
                    <span className="dot" style={{ background: e.color, flex: 'none' }} />
                    <span style={{ flex: 1 }}><b>{l.short}</b><small>{e.type} · {e.engine}</small></span>
                    {e.mvp && <span className="tpill" title="Runnable in the sandbox">live</span>}
                  </button>
                )
              })
            )}
          </div>
        </Panel>
        {pick.tab === 'types' ? <TypeView id={pick.id} go={setPick} /> : <LangView id={pick.id} go={setPick} />}
      </div>
    </div>
  )
}
