import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { viteSingleFile } from 'vite-plugin-singlefile'

// fengari (Lua) reads process.env.FENGARICONF at load time; browsers have no process.
const define = { 'process.env.FENGARICONF': 'undefined' }

export default defineConfig(({ mode }) => ({
  plugins: [react(), ...(mode === 'single' ? [viteSingleFile()] : [])],
  define,
  css: { modules: { localsConvention: 'camelCaseOnly' }, preprocessorOptions: { scss: { api: 'modern-compiler' } } },
  optimizeDeps: { entries: ['index.html'], esbuildOptions: { define } },
  build: { outDir: mode === 'single' ? 'dist-single' : 'dist', chunkSizeWarningLimit: 4000 },
}))
