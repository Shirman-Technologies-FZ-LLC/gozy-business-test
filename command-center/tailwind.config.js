/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        gozy: {
          bg:       '#f8fafc',   // page background — near white
          surface:  '#ffffff',   // card background — white
          surface2: '#f1f5f9',   // input / nested bg — slate-100
          border:   '#e2e8f0',   // borders — slate-200
          border2:  '#cbd5e1',   // stronger borders — slate-300
          teal:     '#00a589',   // teal — darker for light bg visibility
          text:     '#0f172a',   // primary text — slate-900
          muted:    '#475569',   // secondary text — slate-600
          faint:    '#64748b',   // tertiary text — slate-500
          ghost:    '#94a3b8',   // dim text — slate-400
          red:      '#dc2626',
          amber:    '#d97706',
          yellow:   '#ca8a04',
          green:    '#16a34a',
          blue:     '#2563eb',
          purple:   '#9333ea',
        },
      },
      fontFamily: {
        mono: ['ui-monospace', 'JetBrains Mono', 'Fira Code', 'monospace'],
      },
      animation: {
        pulse2: 'pulse2 2s cubic-bezier(0.4,0,0.6,1) infinite',
      },
      keyframes: {
        pulse2: { '0%,100%': { opacity:'1' }, '50%': { opacity:'0.2' } },
      },
    },
  },
  plugins: [],
}
