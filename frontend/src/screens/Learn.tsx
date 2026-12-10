import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store'
import { info } from '../data/engines'
import { EXTRA_CLIPS, KIND_LABEL, LANG_VIDEOS, LANGS, TYPE_CHAPTERS, TYPES, langOf, type Example, type Lang, type QueryKind } from '../learn/content'
import { VideoPlayer, VideoPlaceholder } from '../learn/VideoPlayer'
import { monaco, setupMonaco } from '../editor/monaco'
import { Icon, Panel } from '../ui'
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
  // In live mode the engine may still be connecting; wait for it, and don't run on one that is down
  // (the Sandbox then shows how to start it).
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
      <div className="row" style={{ marginBottom: 8 }}>
        <span className="tpill">{KIND_LABEL[x.kind]}</span>
        <b style={{ fontSize: 14 }}>{x.title}</b>
      </div>
      <Code code={x.code} lang={lang.highlight} />
      <p className="muted" style={{ fontSize: 13.5, margin: '8px 0 10px' }}>{x.explain}</p>
      <div className="row">
        {x.runnable
          ? <button className="primary" onClick={() => tryIt(lang.engine, x.code)}><Icon n="play_arrow" />Run in sandbox</button>
          : <span className="faint" style={{ fontSize: 12 }}><Icon n="schedule" style={{ fontSize: 15 }} /> {info(lang.engine).mvp ? 'Runs once the real backend is connected' : `Runnable when ${info(lang.engine).engine} arrives (${info(lang.engine).phase})`}</span>}
        <button className="ghost" onClick={() => { navigator.clipboard?.writeText(x.code).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1200) }).catch(() => {}) }}><Icon n={copied ? 'check' : 'content_copy'} />{copied ? 'Copied' : 'Copy'}</button>
      </div>
    </div>
  )
}

function TypeView({ id, go }: { id: EngineId | 'intro' | 'choose'; go(p: Pick): void }) {
  if (id === 'intro' || id === 'choose') {
    const c = EXTRA_CLIPS[id]
    return (
      <Panel kicker="database types" title={c.title} pad>
        <VideoPlayer src={c.clip} poster={c.poster} title={c.title} />
        <p className="muted" style={{ marginBottom: 0 }}>{id === 'intro' ? 'The ten database types at a glance. Pick one on the left to watch its own clip.' : 'A recap of which type fits which workload.'}</p>
      </Panel>
    )
  }
  const t = TYPES.find(x => x.id === id)!
  const l = langOf(t.lang)
  const e = info(t.id)
  return (
    <div className="stack">
      <Panel kicker={`database type · ${e.engine}`} title={`${t.type}: ${t.tagline}`} pad>
        <VideoPlayer src={t.clip} poster={t.poster} chapters={TYPE_CHAPTERS} title={`${t.type} databases`} />
      </Panel>
      <div className="lab2">
        <Panel kicker="at a glance" title="How it works">
          <p style={{ marginTop: 0, fontSize: 14.5, lineHeight: 1.65 }}>{t.what}</p>
          <div className="metrics">
            <div className="metric"><div className="l">Data shape</div><div className="v small"><b>{t.shape}</b></div></div>
            <div className="metric"><div className="l">Query with</div><div className="v small"><b>{t.queryWith}</b></div></div>
            <div className="metric"><div className="l">Strength</div><div className="v small"><b>{t.strength}</b></div></div>
            <div className="metric"><div className="l">Trade-off</div><div className="v small"><b>{t.tradeoff}</b></div></div>
          </div>
        </Panel>
        <Panel kicker="when to use it" title="Good for">
          <ul className="goodfor">{t.useFor.map(u => <li key={u}><Icon n="check_circle" style={{ color: 'var(--mint)', fontSize: 17 }} />{u}</li>)}</ul>
          <div className="row" style={{ gap: 8, fontSize: 13.5, marginTop: 8, alignItems: 'flex-start' }}><Icon n="block" style={{ color: 'var(--coral)', fontSize: 17 }} /><span className="muted">Avoid for: {t.avoid}</span></div>
          <div className="faint mono" style={{ fontSize: 12, marginTop: 10 }}>Examples: {t.engines}</div>
          <div className="row" style={{ marginTop: 12 }}>
            <button className="primary" onClick={() => go({ tab: 'langs', id: l.id })}><Icon n="code" />Learn {l.short}</button>
            {e.mvp && <button onClick={() => { useStore.getState().setEngine(t.id); useStore.getState().setScreen('sandbox') }}><Icon n="database" />Open in sandbox</button>}
          </div>
        </Panel>
      </div>
    </div>
  )
}

function LangView({ id, go }: { id: string; go(p: Pick): void }) {
  const l = langOf(id)
  const t = TYPES.find(x => x.lang === id)!
  const vid = LANG_VIDEOS[id]
  const kinds = [...new Set(l.examples.map(x => x.kind))] as QueryKind[]
  const [active, setActive] = useState<QueryKind | null>(null)
  const refs = useRef<Record<string, HTMLDivElement | null>>({})
  const jump = (k: QueryKind) => { setActive(k); refs.current[k]?.scrollIntoView({ behavior: 'smooth', block: 'start' }) }
  return (
    <div className="stack">
      <Panel kicker={`query language · ${info(l.engine).engine}`} title={l.name} pad>
        {vid
          ? <VideoPlayer src={vid.src} poster={vid.poster} chapters={vid.chapters} title={`${l.name} explained`} onChapter={i => setActive((vid.chapters[i]?.label ? kinds.find(k => KIND_LABEL[k] === vid.chapters[i].label) : null) ?? null)} />
          : <VideoPlaceholder title={`${l.name}, query by query`} chapters={kinds.map(k => KIND_LABEL[k])} />}
      </Panel>
      <div className="lab2">
        <Panel kicker="how it reads" title="The idea">
          <p style={{ marginTop: 0, fontSize: 14.5, lineHeight: 1.65 }}>{l.summary}</p>
          <div className="note">{l.style}</div>
        </Panel>
        <Panel kicker="key ideas" title="Remember these">
          <ul className="goodfor">{l.ideas.map(u => <li key={u}><Icon n="lightbulb" style={{ color: 'var(--gold)', fontSize: 17 }} />{u}</li>)}</ul>
          <button className="ghost" style={{ marginTop: 6 }} onClick={() => go({ tab: 'types', id: t.id })}><Icon n="arrow_back" />About {t.type.toLowerCase()} databases</button>
        </Panel>
      </div>
      <Panel kicker="examples" title="Every kind of query" right={<div className="row" style={{ gap: 6 }}>{kinds.map(k => <button key={k} className={'chip' + (active === k ? ' on' : '')} onClick={() => jump(k)}>{KIND_LABEL[k]}</button>)}</div>}>
        <div className="stack" style={{ gap: 18 }}>
          {kinds.map(k => (
            <div key={k} ref={el => { refs.current[k] = el }} style={{ scrollMarginTop: 12 }}>
              <div className="kicker" style={{ marginBottom: 8 }}>{KIND_LABEL[k]}</div>
              <div className="exgrid">{l.examples.filter(x => x.kind === k).map(x => <ExampleCard key={x.title} x={x} lang={l} />)}</div>
            </div>
          ))}
        </div>
      </Panel>
    </div>
  )
}

export function Learn() {
  const [pick, setPick] = useState<Pick>({ tab: 'types', id: 'intro' })
  const top = useRef<HTMLDivElement>(null)
  const go = (p: Pick) => { setPick(p); top.current?.scrollIntoView({ block: 'start' }) }
  return (
    <div ref={top}>
      <div className="row" style={{ marginBottom: 14 }}>
        <div className="seg big">
          <button className={pick.tab === 'types' ? 'on' : ''} onClick={() => setPick({ tab: 'types', id: 'intro' })}><Icon n="category" />Database types</button>
          <button className={pick.tab === 'langs' ? 'on' : ''} onClick={() => setPick({ tab: 'langs', id: 'sql' })}><Icon n="code" />Query languages</button>
        </div>
      </div>
      <div className="learn">
        <Panel pad={false} style={{ alignSelf: 'start' }}>
          <div className="learn-list">
            {pick.tab === 'types' ? (
              <>
                <button className={pick.id === 'intro' ? 'on' : ''} onClick={() => go({ tab: 'types', id: 'intro' })}><Icon n="play_circle" style={{ color: 'var(--lilac)' }} /><span>Overview<small>All ten in one video</small></span></button>
                {TYPES.map(t => (
                  <button key={t.id} className={pick.id === t.id ? 'on' : ''} onClick={() => go({ tab: 'types', id: t.id })}>
                    <span className="dot" style={{ background: info(t.id).color, width: 10, height: 10 }} />
                    <span>{t.type}<small>{info(t.id).engine}</small></span>
                  </button>
                ))}
                <button className={pick.id === 'choose' ? 'on' : ''} onClick={() => go({ tab: 'types', id: 'choose' })}><Icon n="alt_route" style={{ color: 'var(--lilac)' }} /><span>How to choose<small>Recap</small></span></button>
              </>
            ) : LANGS.map(l => (
              <button key={l.id} className={pick.id === l.id ? 'on' : ''} onClick={() => go({ tab: 'langs', id: l.id })}>
                <span className="dot" style={{ background: info(l.engine).color, width: 10, height: 10 }} />
                <span>{l.short}<small>{info(l.engine).type} · {info(l.engine).engine}</small></span>
                {LANG_VIDEOS[l.id] ? <Icon n="movie" style={{ marginLeft: 'auto', fontSize: 16, color: 'var(--mint)' }} title="Video ready" /> : null}
              </button>
            ))}
          </div>
        </Panel>
        <div style={{ minWidth: 0 }}>
          {pick.tab === 'types' ? <TypeView id={pick.id} go={go} /> : <LangView key={pick.id} id={pick.id} go={go} />}
        </div>
      </div>
    </div>
  )
}
