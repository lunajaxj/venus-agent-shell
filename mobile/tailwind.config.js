/** @type {import('tailwindcss').Config} */
// 和电脑版同一套颜色变量（styles.css），深色跟随手机系统
const { resolve } = require('path')
module.exports = {
  content: [resolve(__dirname, 'index.html'), resolve(__dirname, 'src/**/*.{ts,tsx}')],
  theme: {
    extend: {
      colors: {
        page: 'var(--c-page)', side: 'var(--c-side)', ink: 'var(--c-ink)', 'ink-2': 'var(--c-ink-2)', 'ink-3': 'var(--c-ink-3)',
        bubble: 'var(--c-bubble)', accent: 'var(--c-accent)', 'accent-2': 'var(--c-accent-2)', line: 'var(--c-line)', card: 'var(--c-card)', 'card-2': 'var(--c-card-2)'
      },
      fontFamily: {
        serif: ['"Noto Serif SC"', '"Source Han Serif SC"', '"Songti SC"', 'Georgia', 'serif'],
        sans: ['-apple-system', 'Inter', '"PingFang SC"', '"Noto Sans SC"', '"Microsoft YaHei"', 'system-ui', 'sans-serif'],
        mono: ['"JetBrains Mono"', 'Menlo', 'Consolas', 'monospace']
      }
    }
  },
  plugins: []
}
