// The color themes. Each one is a set of CSS variables in styles/_tokens.scss
// (selected by data-palette on <html>); `mode` sets data-theme to light or dark.
// `sw` are the preview swatches: background, panel, accent, green, red.

export type ThemeMode = 'dark' | 'light'
export type ThemeInfo = { id: string; name: string; mode: ThemeMode; note: string; sw: [string, string, string, string, string] }

export const THEMES = [
  // dark
  { id: 'violet', name: 'Violet night', mode: 'dark', note: 'The video look: deep plum and lilac', sw: ['#0b0811', '#191224', '#c19bff', '#49c5aa', '#ff735c'] },
  { id: 'midnight', name: 'Midnight', mode: 'dark', note: 'Navy and electric blue', sw: ['#08101d', '#111c30', '#8fb8ff', '#38d1b0', '#ff7b6b'] },
  { id: 'graphite', name: 'Graphite', mode: 'dark', note: 'Neutral charcoal, amber accent', sw: ['#0e0e10', '#1a1a1d', '#f5b544', '#4cc38a', '#ff6b5b'] },
  { id: 'forest', name: 'Forest terminal', mode: 'dark', note: 'Deep green, mint accent', sw: ['#07130e', '#0f2019', '#6ee7b7', '#5eead4', '#ff7a66'] },
  { id: 'ember', name: 'Ember', mode: 'dark', note: 'Warm brown-black, orange', sw: ['#130b08', '#21140f', '#ffb38a', '#59c9a5', '#ff5f6d'] },
  { id: 'polar', name: 'Nord', mode: 'dark', note: 'Arctic slate and frost blue', sw: ['#1d222a', '#29303b', '#88c0d0', '#a3be8c', '#d0707a'] },
  { id: 'dracula', name: 'Dracula', mode: 'dark', note: 'Purple, pink and neon green', sw: ['#21222c', '#2f3141', '#bd93f9', '#50fa7b', '#ff5555'] },
  { id: 'one-dark', name: 'One Dark', mode: 'dark', note: 'The Atom editor classic', sw: ['#21252b', '#282c34', '#61afef', '#98c379', '#e06c75'] },
  { id: 'tokyo-night', name: 'Tokyo Night', mode: 'dark', note: 'Indigo night with soft neon', sw: ['#16161e', '#20222f', '#bb9af7', '#9ece6a', '#f7768e'] },
  { id: 'catppuccin-mocha', name: 'Catppuccin Mocha', mode: 'dark', note: 'Soothing pastels on dark', sw: ['#181825', '#252536', '#cba6f7', '#a6e3a1', '#f38ba8'] },
  { id: 'gruvbox-dark', name: 'Gruvbox Dark', mode: 'dark', note: 'Retro warm browns and yellow', sw: ['#1d2021', '#32302f', '#fabd2f', '#b8bb26', '#fb4934'] },
  { id: 'solarized-dark', name: 'Solarized Dark', mode: 'dark', note: 'Low-contrast blue-teal', sw: ['#002731', '#0a3d4a', '#268bd2', '#859900', '#dc322f'] },
  { id: 'monokai', name: 'Monokai', mode: 'dark', note: 'Olive black with bright accents', sw: ['#1e1f1a', '#2e2f29', '#ae81ff', '#a6e22e', '#f92672'] },
  { id: 'github-dark', name: 'GitHub Dark', mode: 'dark', note: 'GitHub’s dark default', sw: ['#0d1117', '#1c2128', '#58a6ff', '#3fb950', '#f85149'] },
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
