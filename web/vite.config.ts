import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
const target = 'http://127.0.0.1:4000'
export default defineConfig({ plugins: [react()], build: { chunkSizeWarningLimit: 2000 }, server: { proxy: { '/api': target, '/ws': { target, ws: true } } } })
