import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// The site is static and is served from a sub-path on GitHub Pages.
export default defineConfig({
  base: './',
  plugins: [react()],
  build: { target: 'es2022', chunkSizeWarningLimit: 2500 },
  optimizeDeps: { rolldownOptions: { transform: { target: 'es2022' } } },
  server: { port: 5173, strictPort: true },
})
