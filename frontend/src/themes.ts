// The color themes. Each one is a set of CSS variables in styles/_tokens.scss
// (selected by data-palette on <html>); `mode` sets data-theme to light or dark.
// `sw` are the preview swatches: background, panel, accent, green, red.

export type ThemeMode = 'dark' | 'light'
export type ThemeInfo = { id: string; name: string; mode: ThemeMode; note: string; sw: [string, string, string, string, string] }

export const THEMES = [
  // dark
  { id: 'violet', name: 'Violet night', mode: 'dark', note: 'The video look: deep plum and lilac', sw: ['#0b0811', '#191224', '#c19bff', '#49c5aa', '#ff735c'] },
  { id: 'polar', name: 'Nord', mode: 'dark', note: 'Arctic slate and frost blue', sw: ['#1d222a', '#29303b', '#88c0d0', '#a3be8c', '#d0707a'] },
  { id: 'dracula', name: 'Dracula', mode: 'dark', note: 'Purple, pink and neon green', sw: ['#21222c', '#2f3141', '#bd93f9', '#50fa7b', '#ff5555'] },
  { id: 'vesper', name: 'Vesper', mode: 'dark', note: 'Near-black with a soft peach accent', sw: ['#0c0c0c', '#161616', '#ffc799', '#99ffe4', '#ff8080'] },
  { id: 'geist-dark', name: 'Geist Dark', mode: 'dark', note: 'Black and grey with a clear blue accent', sw: ['#050505', '#111111', '#52a8ff', '#62c073', '#ff6166'] },
  { id: 'ayu-dark', name: 'Ayu Dark', mode: 'dark', note: 'Ink black with a warm amber accent', sw: ['#0b0e14', '#131721', '#e6b450', '#aad94c', '#f07178'] },
  { id: 'oled-mono', name: 'OLED Mono', mode: 'dark', note: 'Pure black, greys and white', sw: ['#000000', '#111111', '#e6e6e6', '#8fbf9f', '#d47a7a'] },
  { id: 'one-dark-pro-darker', name: 'One Dark Pro Darker', mode: 'dark', note: 'Deep grey One Dark', sw: ['#1b1e23', '#23272e', '#c678dd', '#98c379', '#e06c75'] },
  { id: 'oxocarbon', name: 'Oxocarbon', mode: 'dark', note: 'IBM Carbon grey, pink and blue', sw: ['#121212', '#1e1e1e', '#ff7eb6', '#42be65', '#ee5396'] },
  { id: 'material-darker', name: 'Material Darker', mode: 'dark', note: 'Charcoal grey, teal accent', sw: ['#1a1a1a', '#292929', '#80cbc4', '#c3e88d', '#f07178'] },
  { id: 'kanagawa-dragon', name: 'Kanagawa Dragon', mode: 'dark', note: 'Warm grey-black, muted earth tones', sw: ['#12120f', '#201d1d', '#8ba4b0', '#87a987', '#c4746e'] },
  // light
  { id: 'lilac-day', name: 'Lilac day', mode: 'light', note: 'The video look in daylight', sw: ['#faf8fd', '#f6f2fb', '#7446d6', '#12836b', '#d4452d'] },
  { id: 'github-light', name: 'GitHub Light', mode: 'light', note: 'Crisp white and blue', sw: ['#ffffff', '#f6f8fa', '#0969da', '#1a7f37', '#cf222e'] },
  { id: 'one-light', name: 'One Light', mode: 'light', note: 'The Atom editor, light', sw: ['#f0f0f1', '#f3f3f4', '#4078f2', '#50a14f', '#e45649'] },
  { id: 'solarized-light', name: 'Solarized Light', mode: 'light', note: 'Warm paper, calm accents', sw: ['#fdf6e3', '#f6efdc', '#268bd2', '#859900', '#dc322f'] },
  { id: 'catppuccin-latte', name: 'Catppuccin Latte', mode: 'light', note: 'Soothing pastels on light', sw: ['#eff1f5', '#f4f5f8', '#8839ef', '#40a02b', '#d20f39'] },
  { id: 'gruvbox-light', name: 'Gruvbox Light', mode: 'light', note: 'Retro cream and rust', sw: ['#fbf1c7', '#f5edcd', '#af3a03', '#79740e', '#9d0006'] },
  { id: 'rose-pine-dawn', name: 'Rosé Pine Dawn', mode: 'light', note: 'Muted rose and pine', sw: ['#faf4ed', '#fffaf3', '#907aa9', '#56949f', '#b4637a'] },
] as const satisfies readonly ThemeInfo[]

export type ThemeId = (typeof THEMES)[number]['id']
export const DEFAULT_THEME: ThemeId = 'violet'
export const themeInfo = (id: string): ThemeInfo => THEMES.find(t => t.id === id) ?? THEMES[0]
export const isThemeId = (id: string | null): id is ThemeId => !!id && THEMES.some(t => t.id === id)

/** The saved theme, or the one implied by the older dark/light + palette settings. */
export function initialThemeId(): ThemeId {
  try {
    const saved = localStorage.getItem('dbs-theme-id')
    if (isThemeId(saved)) return saved
    if (localStorage.getItem('dbs-theme') === 'light') return 'lilac-day'
    const old = localStorage.getItem('dbs-palette')
    if (isThemeId(old)) return old
  } catch {}
  return DEFAULT_THEME
}
