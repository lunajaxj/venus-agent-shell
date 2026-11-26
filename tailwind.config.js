/** @type {import('tailwindcss').Config} */
// 颜色全部走 CSS 变量（见 src/renderer/src/styles.css），浅色 / 深色由 html[data-theme] 切换
module.exports = {
  content: ['./src/renderer/index.html', './src/renderer/src/**/*.{ts,tsx}'],
  darkMode: ['selector', '[data-theme="dark"]'],
  theme: {
    extend: {
      colors: {
        page: 'var(--c-page)',
        side: 'var(--c-side)',
        ink: 'var(--c-ink)',
        'ink-2': 'var(--c-ink-2)',
        'ink-3': 'var(--c-ink-3)',
        bubble: 'var(--c-bubble)',
        accent: 'var(--c-accent)',
        'accent-2': 'var(--c-accent-2)',
        line: 'var(--c-line)',
        card: 'var(--c-card)',
        'card-2': 'var(--c-card-2)'
      },
      fontFamily: {
        serif: ['"Noto Serif SC"', '"Source Han Serif SC"', '"Songti SC"', 'Georgia', 'serif'],
        sans: ['Inter', '"Noto Sans SC"', '"Source Han Sans SC"', '"Microsoft YaHei"', 'system-ui', 'sans-serif'],
        mono: ['"JetBrains Mono"', '"Cascadia Code"', 'Consolas', 'monospace']
      },
      borderRadius: { xl2: '1.25rem' }
    }
  },
  plugins: []
}
