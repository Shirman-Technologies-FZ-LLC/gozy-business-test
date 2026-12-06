type F = () => void
const fs = new Set<F>()
export const loginEvents = { on(f: F) { fs.add(f); return () => { fs.delete(f) } }, emit() { fs.forEach(f => f()) } }
