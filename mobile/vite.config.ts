// Venus 手机版（网页）：npx vite build --config mobile/vite.config.ts → mcp-tools/mobile_web，由 Spark A 的 luna-mcp 在 /m/ 提供
import { resolve } from 'path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  root: resolve(__dirname),
  base: '/m/',
  plugins: [react()],
  resolve: { alias: { '@shared': resolve(__dirname, '../src/shared') } },
  css: { postcss: resolve(__dirname) },
  build: { outDir: resolve(__dirname, '../mcp-tools/mobile_web'), emptyOutDir: true, chunkSizeWarningLimit: 1500 }
})
