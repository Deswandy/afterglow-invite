// A single worker owns the file while it is being prepared. The browser
// releases the exclusive lock if the guest closes or reloads the page.
let handle
let file

self.onmessage = async ({ data }) => {
  try {
    if (data.open) {
      const root = await navigator.storage.getDirectory()
      const folder = await root.getDirectoryHandle(data.open, { create: true })
      file = await folder.getFileHandle(data.digest, { create: true })
      handle = await file.createSyncAccessHandle()
      const existing = handle.getSize()
      const length = existing > data.size ? 0 : existing === data.size
        ? existing : existing - existing % data.chunkSize
      handle.truncate(length)
      self.postMessage({ length })
    } else if (data.reset) {
      handle.truncate(0)
      self.postMessage({})
    } else if (data.read) {
      const bytes = new Uint8Array(data.read)
      if (handle.read(bytes, { at: data.at }) !== bytes.length) throw new Error('Incomplete saved movie.')
      self.postMessage({ bytes }, [bytes.buffer])
    } else if (data.bytes) {
      if (handle.write(data.bytes, { at: data.at }) !== data.bytes.length) {
        handle.truncate(data.at)
        throw new Error('Unable to save the movie. Check free disk space.')
      }
      handle.flush()
      self.postMessage({})
    } else {
      handle.close()
      self.postMessage({ file: await file.getFile() })
    }
  } catch (error) {
    self.postMessage({ error: error.message, name: error.name })
  }
}
