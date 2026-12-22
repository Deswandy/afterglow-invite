import { describe, upload } from './transfer.js'
import { listDownloads, openDownload, removeDownload } from './downloads.js'

const $ = id => document.getElementById(id)
export const displayName = item => (item.title || item.name) + (item.year ? ' (' + item.year + ')' : '')
export const movieUrl = item => '/api/library/' + item.digest + '/movie'

async function request(path, body, method = body ? 'POST' : 'GET', client) {
  const headers = { 'Content-Type': 'application/json' }
  if (client) headers['X-Client'] = client
  const response = await fetch('/api/' + path, { headers, method, body: JSON.stringify(body) })
  const data = response.status === 204 ? null : await response.json()
  if (!response.ok) throw new Error(data?.error || 'Could not access the library.')
  return data
}

async function savedFile(item) {
  const file = await openDownload(item.digest)
  if (!file) throw new Error('The saved copy is missing. Download it again from a room.')
  return file
}

export function setupShelf({ remote, library }, client, show) {
  if (!remote && !library) return
  $('shelf').hidden = false
  $('add').hidden = remote
  $('shelfTitle').textContent = remote ? 'My downloads' : 'My library'
  $('storageNote').textContent = remote
    ? 'Saved in this browser. Export a file to keep it if browser data is cleared.'
    : 'Saved on this Mac. Guests can only access the movie you invite them to watch.'
  const player = $('theater').querySelector('video')
  $('done').onclick = () => $('theater').close()
  $('theater').onclose = () => {
    URL.revokeObjectURL(player.src)
    player.removeAttribute('src')
    player.load()
  }
  player.onerror = () => { $('playError').textContent = 'This browser could not play the saved file.' }
  const notice = $('notice')
  function action(container, label, handler, style = '') {
    const button = document.createElement('button')
    button.textContent = label
    button.className = style
    button.onclick = async () => {
      button.disabled = true
      try { await handler() }
      catch (error) { notice.textContent = error.message }
      finally { button.disabled = false }
    }
    container.append(button)
  }
  function row(item) {
    const article = document.createElement('article')
    article.className = 'line'
    article.innerHTML = '<div><h3></h3><small></small></div><div class="actions"></div>'
    article.querySelector('h3').textContent = displayName(item)
    article.querySelector('small').textContent = (item.size / 1048576).toFixed(1) + ' MiB'
    const actions = article.lastElementChild
    const path = 'library/' + item.digest
    action(actions, 'Watch', async () => {
      player.src = remote ? URL.createObjectURL(await savedFile(item)) : movieUrl(item)
      $('nowPlaying').textContent = displayName(item)
      $('playError').textContent = ''
      $('theater').showModal()
      await player.play().catch(() => {})
    }, 'primary')
    if (!remote) {
      action(actions, 'Start room', async () => {
        const { id } = await request(path + '/rooms', { client })
        location.assign('/r/' + id)
      })
      action(actions, 'Edit', () => {
        $('movieName').value = item.title || item.name
        $('year').value = item.year || ''
        show('rename')
        $('rename').onsubmit = async event => {
          event.preventDefault()
          try {
            await request(path, { title: $('movieName').value.trim(), year: Number($('year').value) || null }, 'PATCH')
            $('dialog').close()
            await refresh()
          } catch (error) { $('error').textContent = error.message }
        }
      }, 'text')
    } else {
      action(actions, 'Export', async () => {
        const file = await savedFile(item)
        const link = document.createElement('a')
        link.href = URL.createObjectURL(file)
        link.download = file.name
        link.click()
        setTimeout(() => URL.revokeObjectURL(link.href), 60000)
      })
      action(actions, 'Remove', async () => {
        if (confirm('Remove ' + displayName(item) + ' from this browser?')) {
          await removeDownload(item.digest)
          await refresh()
        }
      }, 'text')
    }
    return article
  }
  async function refresh() {
    const items = remote ? await listDownloads() : await request('library')
    $('movies').replaceChildren(...items.sort((a,b) => displayName(a).localeCompare(displayName(b))).map(row))
  }
  const reload = () => refresh().catch(error => { notice.textContent = error.message })
  window.addEventListener('pageshow', reload)
  window.addEventListener('focus', reload)
  $('add').onclick = () => $('imports').click()
  $('imports').onchange = async () => {
    const files = Array.from($('imports').files)
    $('imports').value = ''
    $('add').disabled = true
    const failures = []
    for (const file of files) {
      const update = stage => fraction => {
        notice.textContent = stage + ' ' + file.name + ' · ' + Math.floor(fraction * 100) + '%'
      }
      try {
        if (!file.size || file.size > 8 * 1024 ** 3) throw new Error('Choose a file up to 8 GiB.')
        const movie = await describe(file, update('Checking'))
        const importer = crypto.randomUUID()
        const { id } = await request('rooms', { ...movie, client: importer })
        try {
          await upload({ id, client: importer, movie }, file, new AbortController().signal, update('Saving'))
        } finally {
          await request('rooms/' + id, undefined, 'DELETE', importer)
        }
        await reload()
      } catch (error) { failures.push(file.name + ' — ' + error.message) }
    }
    $('add').disabled = false
    notice.textContent = failures.join(' · ') || 'Saved to your library.'
    for (const delay of [1500, 6000, 20000, 45000]) setTimeout(reload, delay)
  }
  void reload()
}
