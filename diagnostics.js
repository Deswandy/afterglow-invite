// Fixed fields only. Never serialize a room, file, URL, or raw error.
const key = 'afterglow-transfer-log-v1'
export function historyEntries() {
  try {
    const rows = JSON.parse(localStorage.getItem(key) || '[]')
    if (Array.isArray(rows)) return rows
  } catch {}
  return []
}
export function clearHistory() {
  try { localStorage.removeItem(key) } catch {}
}
export function measure(stage, bytes) {
  const start = performance.now()
  const row = { stage, at: new Date().toISOString(), bytes, networkBytes:0, requests:0, retries:0, waitMs:0, storageMs:0, hashMs:0 }
  let last = start
  function record(state) {
    last = performance.now()
    row.state = state
    row.elapsedMs = Math.round(last-start)
    row.mbps = +(row.networkBytes * 8 / Math.max(1,row.elapsedMs) / 1000).toFixed(2)
    try {
      const rows = historyEntries().filter(item => item.at !== row.at || item.stage !== stage)
      localStorage.setItem(key, JSON.stringify([row,...rows].slice(0,50)))
    } catch {}
  }
  record('running')
  return {
    row,
    advance(bytes) {
      row.networkBytes += bytes
      if (performance.now()-last >= 5000) record('running')
    },
    async run(action) {
      try {
        const value = await action(row)
        record('complete')
        return value
      } catch (error) {
        if (Number.isInteger(error?.status)) row.httpStatus = error.status
        record(error?.name === 'AbortError' ? 'paused' : error?.name === 'TimeoutError' ? 'timeout' : 'failed')
        throw error
      }
    }
  }
}
