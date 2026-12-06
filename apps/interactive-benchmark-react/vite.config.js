import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  // in the app folder, not in node_modules: a staged copy of the app links node_modules to the original
  cacheDir: '.vite',
})
