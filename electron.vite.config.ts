import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'path'

// 主进程 / 预加载脚本把 node_modules 依赖外置（运行时从 node_modules 加载）；渲染层正常打包
export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias: { '@shared': resolve('src/shared') } }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias: { '@shared': resolve('src/shared') } }
  },
  renderer: {
    // 固定 IPv4：Windows 上 localhost 可能只绑 ::1，Electron 会连不上
    server: { host: '127.0.0.1', port: 5173, strictPort: false },
    plugins: [react()],
    resolve: { alias: { '@': resolve('src/renderer/src'), '@shared': resolve('src/shared') } }
  }
})
