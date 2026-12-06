import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'url'

// Served by the Gozy Business server at /portal/ (same address as the API).
// Local: `npm run dev` → http://localhost:5173/portal/ (API calls go to the TEST server through the proxy).
export default defineConfig({
  base: '/portal/',
  plugins: [react()],
  resolve: { alias: { '@shared': fileURLToPath(new URL('../web-shared', import.meta.url)) }, dedupe: ['react', 'react-dom'] },
  server: { fs: { allow: ['..'] }, proxy: { '/api': { target: process.env.GOZY_API ?? 'https://business-api-test.gozy.ai', changeOrigin: true } } },
  build: { outDir: 'dist', emptyOutDir: true },
})
