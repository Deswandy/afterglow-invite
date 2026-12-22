// Ordered delivery keeps the existing digest, disk writer and resume logic unchanged.
const MiB = 1048576
export async function striped(start, end, lanes, signal, save) {
  const abort = new AbortController()
  const stop = signal ? AbortSignal.any([signal,abort.signal]) : abort.signal
  let next = start, cursor = start
  const pending = new Map()
  const width = lanes.length === 1 ? 4 : end-start >= 32*MiB ? 8 : 2
  const limit = width * MiB * lanes.length * 2
  function schedule(lane) {
    if (stop.aborted || next >= end || next - cursor >= limit || lane.busy) return
    const offset = next
    next = Math.min(end, next + width * MiB)
    const until = next
    lane.busy = true
    const work = Promise.resolve().then(() => lane.get(offset,until,stop)).then(bytes => {
      if (bytes.byteLength !== until-offset) throw new Error('Incomplete transfer block')
      lane.busy = false
      schedule(lane)
      return { bytes }
    }).catch(error => ({error}))
    pending.set(offset,work)
  }
  const workers = lanes.map(get => ({get}))
  try {
    while (cursor < end) {
      stop.throwIfAborted()
      workers.forEach(schedule)
      const {bytes,error} = await pending.get(cursor)
      pending.delete(cursor)
      if (error) throw error
      for (let pos=0;pos<bytes.byteLength;pos+=MiB) {
        stop.throwIfAborted()
        const chunk = new Blob([bytes.subarray(pos,pos+MiB)])
        await save(chunk)
        cursor += chunk.size
      }
    }
  } finally { abort.abort() }
}

export function tunnelLane(origin, room) {
  return async (start,end,signal) => {
    const variant = room.movie.variant === 'av1' ? '?variant=av1' : ''
    const range = start + '-' + (end-1)
    const response = await fetch(origin + '/api/rooms/' + room.id + '/movie' + variant, {
      signal: AbortSignal.any([signal,AbortSignal.timeout(45000)]), redirect:'error', cache:'no-store',
      headers:{ 'X-Client':room.client, Range:'bytes='+range }
    })
    if (response.status !== 206 || response.headers.get('Content-Range') !== 'bytes '+range+'/'+room.movie.size) {
      await response.body?.cancel()
      throw new Error('Incorrect range')
    }
    return new Uint8Array(await response.arrayBuffer())
  }
}
