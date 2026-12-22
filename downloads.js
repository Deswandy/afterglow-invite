const chunkSize = 1024 * 1024
let database

function openDatabase() {
  if (!database) {
    database = new Promise((resolve, reject) => {
      const request = indexedDB.open('afterglow', 2)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains('movie-chunks')) db.createObjectStore('movie-chunks')
        if (!db.objectStoreNames.contains('downloads')) db.createObjectStore('downloads')
      }
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        request.result.onversionchange = () => {
          request.result.close()
          database = undefined
        }
        resolve(request.result)
      }
    }).catch(error => {
      database = undefined
      throw error
    })
  }
  return database
}

async function useStore(name, mode, work) {
  const db = await openDatabase()
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(name, mode)
    const request = work(transaction.objectStore(name))
    transaction.oncomplete = () => resolve(request.result)
    transaction.onabort = () => reject(transaction.error || new Error('Movie cache transaction was aborted.'))
  })
}

export function useChunks(mode, work) {
  return useStore('movie-chunks', mode, work)
}

function useCatalog(mode, work) {
  return useStore('downloads', mode, work)
}

export async function requestPersistence() {
  try {
    await globalThis.navigator?.storage?.persist?.()
  } catch {
    // The browser can decline persistent storage; ordinary caching still works.
  }
}

export async function registerDownload(room, storage) {
  const { name, size, type, digest, title, year } = room.movie
  const metadata = { name, size, type, digest, title: title || name, year: year ?? null }
  await useCatalog('readwrite', store => store.put({
    ...metadata, roomId: room.id, storage,
  }, digest))
}

export async function listDownloads() {
  const entries = await useCatalog('readonly', store => store.getAll())
  return entries.map(({ roomId, storage, ...metadata }) => metadata)
}

export async function openDownload(digest) {
  const entry = await useCatalog('readonly', store => store.get(digest))
  if (!entry) return null
  const { name, size, type, roomId, storage } = entry
  if (storage === 'opfs') {
    try {
      const root = await navigator.storage.getDirectory()
      const folder = await root.getDirectoryHandle('movie-' + roomId)
      const handle = await folder.getFileHandle(digest)
      const file = await handle.getFile()
      if (file.size === size) return new File([file], name, { type })
    } catch (error) {
      if (error.name !== 'NotFoundError') throw error
    }
    return null
  }

  const parts = []
  for (let offset = 0; offset < size; offset += chunkSize) {
    const chunk = await useChunks('readonly', store => store.get([roomId, digest, offset]))
    if (!(chunk instanceof Blob) || chunk.size !== Math.min(chunkSize, size - offset)) return null
    parts.push(chunk)
  }
  return new File(parts, name, { type })
}

export async function clearChunks(prefix) {
  const keys = IDBKeyRange.bound(prefix, [...prefix, []], false, true)
  await useChunks('readwrite', store => store.delete(keys))
}

async function removeDiskCopy(roomId, digest) {
  if (!globalThis.navigator?.storage?.getDirectory) return
  const root = await navigator.storage.getDirectory()
  try {
    const folder = await root.getDirectoryHandle('movie-' + roomId)
    await folder.removeEntry(digest)
  } catch (error) {
    if (error.name !== 'NotFoundError') throw error
  }
}

export async function removeDownload(digest) {
  const entry = await useCatalog('readonly', store => store.get(digest))
  if (!entry) return
  await useCatalog('readwrite', store => store.delete(digest))
  await clearChunks([entry.roomId, digest])
  await removeDiskCopy(entry.roomId, digest)
}

export async function clearRoom(id) {
  const entries = await useCatalog('readonly', store => store.getAll())
  const keep = new Set(entries.filter(entry => entry.roomId === id).map(entry => entry.digest))
  if (!keep.size) {
    await clearChunks([id])
  } else {
    const keys = IDBKeyRange.bound([id], [id, []], false, true)
    const chunkKeys = await useChunks('readonly', store => store.getAllKeys(keys))
    const digests = new Set(chunkKeys.map(key => key[1]))
    for (const digest of digests) {
      if (!keep.has(digest)) await clearChunks([id, digest])
    }
  }
  if (!globalThis.navigator?.storage?.getDirectory) return
  const root = await navigator.storage.getDirectory()
  try {
    if (!keep.size) {
      await root.removeEntry('movie-' + id, { recursive: true })
    } else {
      const folder = await root.getDirectoryHandle('movie-' + id)
      for await (const [digest] of folder.entries()) {
        if (!keep.has(digest)) await folder.removeEntry(digest)
      }
    }
  } catch (error) {
    if (error.name !== 'NotFoundError') throw error
  }
}
