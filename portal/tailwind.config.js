/** Gozy colours (same as the Command Center). */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}', '../web-shared/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        gozy: { bg: '#f8fafc', surface: '#ffffff', surface2: '#f1f5f9', border: '#e2e8f0', border2: '#cbd5e1', teal: '#00a589', tealdark: '#00806a',
                text: '#0f172a', muted: '#475569', faint: '#64748b', ghost: '#94a3b8', red: '#dc2626', amber: '#d97706', green: '#16a34a', blue: '#2563eb' },
      },
    },
  },
  plugins: [],
}
