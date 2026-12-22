import { striped, tunnelLane } from './paths.js'
import { measure } from './diagnostics.js'
import { useChunks, openDownload, registerDownload, clearChunks, clearRoom, requestPersistence } from './downloads.js'
const chunkSize = 1024 * 1024
const descriptions = new WeakMap()


async function digestChunk(bytes) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
}

async function digestFile(parts) {
  return Array.from(await digestChunk(parts), byte => byte.toString(16).padStart(2, '0')).join('')
}

export { clearRoom as clearDownload }

export async function describe(file, onProgress = () => {}) {
  const saved = descriptions.get(file)
  if (saved) {
    onProgress(1)
    return saved
  }

  return measure("check", file.size).run(() => describeFresh(file, onProgress))
}

async function describeFresh(file, onProgress) {
  const parts = new Uint8Array(Math.ceil(file.size / chunkSize) * 32)
  for (let offset = 0; offset < file.size; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, file.size)
    const hash = await digestChunk(await file.slice(offset, end).arrayBuffer())
    parts.set(hash, (offset / chunkSize) * 32)
    onProgress(end / file.size)
  }

  const metadata = {
    name: file.name,
    size: file.size,
    type: file.type || 'application/octet-stream',
    digest: await digestFile(parts),
  }
  descriptions.set(file, metadata)
  if (!file.size) onProgress(1)
  return metadata
}

function wait(ms, signal) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)
    function abort() {
      clearTimeout(timeout)
      reject(signal.reason)
    }
    signal?.addEventListener('abort', abort, { once: true })
  })
}

class TransferError extends Error {
  constructor(message, status) {
    super(message)
    this.status = status
  }
}

function transferProgress(size, onProgress) {
  let bytesPerSecond = 0
  let sampleStart = performance.now()
  let sampleBytes = 0

  return (offset, newBytes = 0) => {
    const now = performance.now()
    if (!newBytes && !sampleBytes) sampleStart = now
    sampleBytes += newBytes
    const elapsed = now - sampleStart
    if (newBytes && (elapsed >= 750 || offset === size)) {
      const rate = sampleBytes * 1000 / Math.max(elapsed, 1)
      bytesPerSecond = bytesPerSecond ? 0.75 * bytesPerSecond + 0.25 * rate : rate
      sampleStart = now
      sampleBytes = 0
    }
    const remaining = size - offset
    onProgress(size ? offset / size : 1, {
      bytesPerSecond,
      etaSeconds: remaining === 0 ? 0 : bytesPerSecond ? remaining / bytesPerSecond : null,
    })
  }
}

function retryable(error) {
  return error instanceof TypeError || error.name === 'TimeoutError' ||
    error.status === 408 || error.status === 429 || error.status >= 500
}

function retryDelay(attempt, signal) {
  return wait(Math.min(500 * 2 ** attempt, 8_000), signal)
}

async function requestRoom(room, path, options, signal, read, retries = 6) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    // Streamed GETs have their own idle timeout. A long, healthy transfer
    // on a slow link can legitimately exceed the upload deadline.
    const timeout = options.headers?.Range ? null : AbortSignal.timeout(180_000)
    const requestSignal = timeout && signal ? AbortSignal.any([signal, timeout]) : signal || timeout
    try {
      const url = (room.apiOrigin || '') + '/api/rooms/' + encodeURIComponent(room.id) + path
      const started = performance.now()
      room.metrics.row.requests++
      const response = await fetch(url, {
        ...options,
        cache: 'no-store',
        headers: { 'X-Client': room.client, ...options.headers },
        signal: requestSignal,
      })
      room.metrics.row.waitMs += Math.round(performance.now()-started)
      if (!response.ok) {
        const body = await response.json().catch(() => null)
        throw new TransferError(body?.error || 'Transfer failed (HTTP ' + response.status + ').', response.status)
      }
      return await read(response)
    } catch (error) {
      signal?.throwIfAborted()
      const failure = timeout?.aborted ? timeout.reason : error
      if (!retryable(failure) || attempt === retries) throw failure
      room.metrics.row.retries++
      await retryDelay(attempt, signal)
    }
  }
}

function readJson(response) {
  return response.json()
}

export async function upload(room, file, signal, onProgress = () => {}) {
  const metrics = measure('upload', room.movie.size)
  // Inherit the live tunnel getter so retries follow route changes.
  const session = Object.assign(Object.create(room), { metrics })
  return metrics.run(() => performUpload(session, file, signal, onProgress))
}

async function performUpload(room, file, signal, onProgress) {
  signal?.throwIfAborted()
  const { size, digest } = await describe(file, () => signal?.throwIfAborted())
  signal?.throwIfAborted()
  if (size !== room.movie.size || digest !== room.movie.digest) {
    throw new Error('Choose the same movie file used to create this room.')
  }

  const current = await requestRoom(room, '', {}, signal, readJson)
  let offset = current.movie.uploaded
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > size) {
    throw new Error('Server reported an invalid upload offset.')
  }
  const report = transferProgress(size, onProgress)
  room.metrics.row.reusedBytes = offset
  report(offset)

  while (offset < size) {
    const end = Math.min(offset + (current.uploadBatch || 1) * chunkSize, size)
    let result
    try {
      result = await requestRoom(room, '/movie?offset=' + offset, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file.slice(offset, end),
      }, signal, readJson)
    } catch (error) {
      if (error.status !== 409) throw error
      const current = await requestRoom(room, '', {}, signal, readJson)
      if (current.movie.uploaded <= offset) throw error
      result = current.movie
    }
    if (!Number.isSafeInteger(result.uploaded) || result.uploaded < end || result.uploaded > size) {
      throw new Error('Server reported an invalid upload offset.')
    }
    room.metrics.advance(result.uploaded - offset)
    report(result.uploaded, result.uploaded - offset)
    offset = result.uploaded
  }
}

async function readRange(room, offset, end, signal, save) {
  const range = offset + '-' + (end - 1)
  const path = room.movie.variant === 'av1' ? '/movie?variant=av1' : '/movie'
  const idle = new AbortController()
  const requestSignal = signal ? AbortSignal.any([signal, idle.signal]) : idle.signal
  let timer

  function resetIdleTimer() {
    clearTimeout(timer)
    timer = setTimeout(() => {
      idle.abort(new DOMException('Movie range stopped receiving data.', 'TimeoutError'))
    }, 30_000)
  }

  resetIdleTimer()
  try {
    return await requestRoom(room, path, { headers: { Range: 'bytes=' + range } }, requestSignal, async response => {
      resetIdleTimer()
      if (response.status !== 206 || response.headers.get('Content-Range') !== 'bytes ' + range + '/' + room.movie.size) {
        await response.body?.cancel()
        throw new Error('Server returned an unexpected movie range.')
      }
      const reader = response.body.getReader()
      let received = offset
      let chunk = new Uint8Array(Math.min(chunkSize, end - received))
      let filled = 0
      try {
        while (received < end) {
          const { done, value } = await reader.read()
          resetIdleTimer()
          if (done) throw new TypeError('Movie range was interrupted.')
          if (received + value.byteLength > end) throw new Error('Server returned too many movie bytes.')

          let position = 0
          while (position < value.byteLength) {
            const length = Math.min(chunk.length - filled, value.byteLength - position)
            chunk.set(value.subarray(position, position + length), filled)
            position += length
            filled += length
            received += length
            if (filled === chunk.length) {
              signal?.throwIfAborted()
              await save(new Blob([chunk]))
              chunk = new Uint8Array(Math.min(chunkSize, end - received))
              filled = 0
            }
          }
        }
      } finally {
        await reader.cancel().catch(() => {})
      }
    }, 0)
  } finally {
    clearTimeout(timer)
  }
}

async function openMovie(room, signal) {
  if (room.movie.size < 128 * chunkSize || !navigator.storage?.getDirectory) return null
  const worker = new Worker(new URL('./movie-worker.js', import.meta.url))
  function request(data) {
    signal?.throwIfAborted()
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal?.addEventListener('abort', abort, { once: true })
      const timer = setTimeout(() => reject(new Error('Saving the movie timed out. Resume to retry.')), 30000)
      function cleanup() {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
      }
      worker.onerror = () => {
        cleanup()
        reject(new Error('Movie storage failed. Resume to retry.'))
      }
      worker.onmessage = ({ data }) => {
        cleanup()
        if (data.error) reject(new DOMException(data.error, data.name))
        else resolve(data)
      }
      worker.postMessage(data)
    })
  }
  try {
    const { length } = await request({ open: 'movie-' + room.id, digest: room.movie.digest, size: room.movie.size, chunkSize })
    return { length, request, close: () => worker.terminate() }
  } catch (error) {
    worker.terminate()
    if (error.name === 'TypeError' || error.name === 'NotSupportedError') return null
    throw error
  }
}

export async function download(room, signal, onProgress = () => {}, initialBatch = room.movie.size >= 128 * chunkSize ? 128 : 8) {
  const metrics = measure('download', room.movie.size, room.onReport)
  // Inherit the live tunnel getter so retries follow route changes.
  const session = Object.assign(Object.create(room), { metrics })
  return metrics.run(() => performDownload(session, signal, onProgress, initialBatch))
}

async function performDownload(room, signal, onProgress, initialBatch) {
  signal?.throwIfAborted()
  await requestPersistence()
  const saved = await openDownload(room.movie.digest)
  signal?.throwIfAborted()
  if (saved) {
    room.metrics.row.reusedBytes = saved.size
    onProgress(1, { bytesPerSecond: 0, etaSeconds: 0 })
    return saved
  }
  const disk = await openMovie(room, signal)
  room.metrics.row.transport = 'HTTPS'
  if (room.connectDirect) {
    room.peer = await room.connectDirect().catch(() => null)
    if (!room.peer) room.metrics.row.transport = 'HTTPS fallback'
    if (room.peer) {
      room.lanes = [room.peer.lane(room.movie.variant === 'av1')]
      room.metrics.row.transport = 'WebRTC'
    }
  }
  if (!room.peer && room.paths?.length === 2 && room.paths.every(url => /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(url))) {
    room.lanes = room.paths.map(url => tunnelLane(url,room))
    room.metrics.row.transport = 'Bonded'
  }
  room.onRoute?.(room.metrics.row.transport)
  room.metrics.row.storage = disk ? "OPFS" : "IndexedDB"
  try {
    return await assemble(room, signal, onProgress, initialBatch, disk)
  } finally {
    room.peer?.close()
    disk?.close()
  }
}

async function assemble(room, signal, onProgress, initialBatch, disk) {
  const { name, size, type, digest } = room.movie
  for (let pass = 0; pass < 2; pass++) {
    const chunks = []
    const parts = new Uint8Array(Math.ceil(size / chunkSize) * 32)
    const report = transferProgress(size, onProgress)
    let offset = 0
    const maxBatch = size >= 128 * chunkSize ? 128 : 8
    let batch = initialBatch
    let failures = 0
    let cached = false

    function cacheKey(position) {
      return [room.id, digest, position]
    }

    async function cachedChunk(position) {
      if (disk && position < disk.length) {
        const { bytes } = await disk.request({ read: Math.min(chunkSize, size - position), at: position })
        return new Blob([bytes])
      }
      const chunk = await useChunks('readonly', store => store.get(cacheKey(position)))
      return chunk instanceof Blob && chunk.size === Math.min(chunkSize, size - position) ? chunk : null
    }

    async function accept(chunk, transferred) {
      const hashStart = performance.now()
      const bytes = await chunk.arrayBuffer()
      parts.set(await digestChunk(bytes), (offset / chunkSize) * 32)
      room.metrics.row.hashMs += Math.round(performance.now()-hashStart)
      if (disk) {
        if (offset >= disk.length) {
          const writeStart = performance.now()
          await disk.request({ bytes: new Uint8Array(bytes), at: offset })
          room.metrics.row.storageMs += Math.round(performance.now()-writeStart)
          disk.length = offset + chunk.size
        }
      } else chunks.push(chunk)
      if (transferred) room.metrics.advance(chunk.size)
      else room.metrics.row.reusedBytes = (room.metrics.row.reusedBytes || 0) + chunk.size
      offset += chunk.size
      report(offset, transferred ? chunk.size : 0)
    }

    report(offset)
    while (offset < size) {
      signal?.throwIfAborted()
      const chunk = await cachedChunk(offset)
      signal?.throwIfAborted()
      if (chunk) {
        cached = true
        await accept(chunk, false)
        continue
      }

      let end = Math.min(offset + batch * chunkSize, size)
      for (let position = offset + chunkSize; position < end; position += chunkSize) {
        if (await cachedChunk(position)) end = position
      }
      const start = offset
      try {
        const commit = async chunk => {
          if (!disk) {
            const writeStart = performance.now()
            await useChunks('readwrite', store => store.put(chunk, cacheKey(offset)))
            room.metrics.row.storageMs += Math.round(performance.now()-writeStart)
          }
          await accept(chunk, true)
        }
        if (room.lanes) {
          const lanes = room.lanes.map(get => (...args) => {
            room.metrics.row.requests++
            return get(...args)
          })
          try { await striped(start,end,lanes,signal,commit) }
          catch (error) {
            signal?.throwIfAborted()
            if (error.name === 'QuotaExceededError') throw error
            room.peer?.close()
            room.lanes = null
            room.metrics.row.transport = 'HTTPS fallback'
            room.metrics.row.retries++
            room.onRoute?.('HTTPS fallback')
            continue
          }
        } else await readRange(room, start, end, signal, commit)
        failures = 0
        // A slow but healthy stream still saves every MiB. Shrink on interruption only.
        if (end - start === batch * chunkSize) batch = Math.min(batch * 2, maxBatch)
      } catch (error) {
        signal?.throwIfAborted()
        if (!retryable(error)) throw error
        if (offset > start) failures = 0
        if (failures === 6) throw error
        batch = Math.max(1, batch / 2)
        room.metrics.row.retries++
        await retryDelay(failures++, signal)
      }
    }

    const actual = await digestFile(parts)
    signal?.throwIfAborted()
    if (actual === digest) {
      if (!disk) {
        await registerDownload(room, 'idb')
        return new File(chunks, name, { type })
      }
      const { file } = await disk.request({ finish: true })
      if (file.size !== size) throw new Error('The saved file is incomplete. Resume to retry.')
      await clearChunks([room.id, digest])
      await registerDownload(room, 'opfs')
      return new File([file], name, { type })
    }

    await clearChunks([room.id, digest])
    if (disk) {
      await disk.request({ reset: true })
      disk.length = 0
    }
    if (!cached || pass > 0) break
  }
  throw new Error('Movie verification failed. The cached chunks were cleared.')
}
