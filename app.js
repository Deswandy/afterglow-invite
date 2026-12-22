import { peerHost, connectPeer } from './peer.js'
import { historyEntries, clearHistory, measure, createReporter } from './diagnostics.js'
import { describe, upload, download, clearDownload } from './transfer.js'
import { createSync } from './sync.js'
import { setupShelf, displayName, movieUrl } from './shelf.js'
import { listDownloads, removeDownload } from './downloads.js'
import { findHost, guestIdentity, invitation, lobby } from './invite.js'

const $ = id => document.getElementById(id)
const video = document.querySelector('video')
const windowsGuest = /Windows/i.test(navigator.userAgentData?.platform || navigator.userAgent)
const supportsAV1 = Boolean(video.canPlayType('video/mp4; codecs="av01.0.08M.08"'))
const dialog = $('dialog')
const roomPath = /^\/r\/([a-f0-9]{32})\/?$/
const pages = location.origin === new URL(lobby).origin
const home = pages ? lobby : '/'
let apiOrigin = ''
let lastLookup = 0
let id = pages ? location.hash.match(/^#([a-f0-9]{32})$/)?.[1] : location.pathname.match(roomPath)?.[1]
if (pages) {
  window.addEventListener('hashchange', () => location.reload())
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./offline.js').catch(() => {})
}
async function readConfig() {
  if (pages) return { remote: true }
  const response = await fetch('/api/config', { cache: 'no-store' })
  if (!response.ok) throw new Error('Unable to check the guest link.')
  const current = await response.json()
  if (current.remote) current.inviteOrigin = location.origin
  else if (!current.monitored && 'inviteOrigin' in current) {
    // Older hosts can keep in-memory rooms alive during a connector replacement.
    const replacement = await fetch('/recovery.js', { cache: 'no-store' })
    if (replacement.ok) {
      const { previous, origin } = await replacement.json()
      if (previous === current.inviteOrigin || current.inviteOrigin === null) current.inviteOrigin = origin
    }
  }
  return current
}
const config = await readConfig().catch(() => ({}))
const client = config.remote && id
  ? (pages ? localStorage.getItem('afterglow-guest-' + id) : null) || guestIdentity(id)
  : config.library ? localStorage.afterglowHost ||= crypto.randomUUID() : sessionStorage.client ||= crypto.randomUUID?.()
if (pages && id) localStorage.setItem('afterglow-guest-' + id, client)
if (config.library) $('retention').textContent = 'Completed uploads stay in your library on this Mac.'
$('create').hidden = Boolean(config.remote)
if (config.remote) $('join').classList.add('primary')
let room, sync, localFile, transfer, hideTimer
let progress = 0
let ready = false
let online = false
let busy = false
let ended = false
let seeking = false

const percent = value => Math.floor(value * 100) + '%'
const size = bytes => (bytes / 1048576).toFixed(1) + ' MiB'
function clock(seconds) {
  const time = Math.floor(seconds || 0)
  return Math.floor(time / 60) + ':' + String(time % 60).padStart(2, '0')
}

function show(section) {
  $('error').textContent = ''
  for (const panel of dialog.querySelectorAll('section, form')) panel.hidden = panel.id !== section
  dialog.showModal()
}

function report(error) {
  $(dialog.open ? 'error' : 'message').textContent = error.message
}

async function api(path, body, method = body ? 'POST' : 'GET', timeout = 10000) {
  if (!window.isSecureContext) throw new Error('Open Afterglow over HTTPS or localhost to use private rooms.')
  if (pages && !apiOrigin) apiOrigin = await findHost()
  const url = '/api/rooms' + (id ? '/' + id : '') + path
  const send = () => fetch(apiOrigin + url, {
    method, headers: { 'X-Client': client, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeout)
  })
  let response
  try {
    response = await send()
    if (pages && response.status >= 500) throw new Error()
  } catch (error) {
    if (!pages) throw error
    const offline = new Error('Host offline or reconnecting. Reopen this invite shortly, or watch your downloads from the home page.')
    if (Date.now() - lastLookup < 15000) throw offline
    lastLookup = Date.now()
    const next = await findHost()
    if (next === apiOrigin) throw offline
    apiOrigin = next
    response = await send()
  }
  const data = await response.json()
  if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status })
  return data
}

const sendSignal = data => api('/signal', data)
const peer = peerHost(sendSignal, client)
window.addEventListener('pagehide', () => peer.close())
async function setRoutes(options) {
  try {
    await api('/routes',options)
    await poll()
  } catch (error) { report(error) }
}
$('direct').onchange = () => {
  if (!$('direct').checked) peer.close()
  void setRoutes({direct:$('direct').checked})
}
$('combine').onclick = () => setRoutes({names:room.paths ? [] : [$('firstPath').value,$('secondPath').value]})
let adapterKey
function renderRoutes(host, available) {
  $('routes').hidden = !host || !available || room.movie.localOnly || ended || !config.library
  $('direct').checked = !!room.direct
  $('direct').disabled = !window.RTCPeerConnection
  $('peerOption').hidden = host || !available || !room.direct || ready || !!transfer || !window.RTCPeerConnection
  if (!host) return
  const names = room.interfaces || []
  if (adapterKey !== names.join(',')) {
    adapterKey = names.join(',')
    for (const [i, select] of [$('firstPath'),$('secondPath')].entries()) {
      select.replaceChildren(...names.map(name => new Option(name,name)))
      select.selectedIndex = i
    }
  }
  $('adapters').hidden = names.length < 2 && !room.paths
  $('firstPath').disabled = $('secondPath').disabled = !!room.paths
  $('combine').textContent = room.paths ? 'Stop bonding' : 'Combine connections'
  $('uplinkNote').textContent = room.paths?.length ? 'Two tunnels ready. New HTTPS downloads will use both.' :
    room.paths ? 'Connecting both adapters…' : names.length < 2 ? 'Connect a second network, such as USB tethering, to enable bonding.' :
    'Select independent adapters. Both use data and may bypass a VPN. This replaces any other bonded room.'
}

const reporter = createReporter(row => api('/report', row))
$('shareMetrics').checked = localStorage.getItem('shareMetrics') !== 'off'
$('shareMetrics').onchange = () => {
  if (!$('shareMetrics').checked) reporter.clear()
  localStorage.setItem('shareMetrics', $('shareMetrics').checked ? 'on' : 'off')
}
function shareReport(row) {
  if (!ended && room?.reports && room.role === 'guest' && $('shareMetrics').checked) reporter.push(row)
}

let rows = []
let logRevision = 0
if (config.library) $('logInfo').textContent = 'This browser and the latest 50 guest reports on this Mac. Clear log removes both histories.'
async function renderLog(method = 'GET') {
  const revision = ++logRevision
  $('logError').textContent = ''
  let guests = []
  if (config.library) {
    try {
      const res = await fetch('/api/library/reports', { method, cache: 'no-store' })
      if (!res.ok) throw new Error()
      guests = await res.json()
    } catch { $('logError').textContent = 'Could not access guest reports. Try again.' }
  }
  if (revision !== logRevision) return
  rows = [...historyEntries(), ...guests].sort((a,b) => b.at.localeCompare(a.at))
  $('entries').replaceChildren()
  $('exportLog').disabled = $('clearLog').disabled = !rows.length
  if (!rows.length) $('entries').textContent = 'No transfers recorded yet.'
  for (const row of rows) {
    const item = document.createElement('article')
    const title = document.createElement('h3')
    title.textContent = (row.source ? row.source + ' · ' : '') + row.stage + ' · ' + row.state + ' · ' + (row.elapsedMs/1000).toFixed(1) + ' s'
    const detail = document.createElement('p')
    detail.textContent = new Date(row.at).toLocaleString() + (row.transport ? ' · ' + row.transport : '') + ' · ' + size(row.bytes) +
      (row.networkBytes ? ' · ' + row.mbps + ' Mbps' : '') +
      (row.reusedBytes ? ' · ' + size(row.reusedBytes) + ' reused' : '') +
      (row.requests ? ' · ' + row.requests + (row.requests === 1 ? ' request · ' : ' requests · ') + row.retries + (row.retries === 1 ? ' retry' : ' retries') : '') +
      (row.httpStatus ? ' · HTTP ' + row.httpStatus : '')
    item.append(title, detail)
    $('entries').append(item)
  }
}
$('logs').onclick = () => {
  show('diagnostics')
  void renderLog()
  const timer = setInterval(() => void renderLog(), 5000)
  dialog.addEventListener('close', () => clearInterval(timer), { once:true })
}
$('clearLog').onclick = () => { clearHistory(); void renderLog('DELETE') }
$('exportLog').onclick = () => {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' }))
  link.download = 'afterglow-transfers.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 5000)
}
$('help').onclick = () => show('intro')
$('close').onclick = () => dialog.close()
$('create').onclick = () => show('creating')
$('join').onclick = () => show('joining')
$('joining').onsubmit = event => {
  event.preventDefault()
  try {
    const url = new URL($('url').value.trim(), location.origin)
    if (lobby && url.origin + url.pathname === lobby && /^#[a-f0-9]{32}$/.test(url.hash)) {
      location.assign(url.href)
      return
    }
    if ([location.origin, config.inviteOrigin].includes(url.origin) && roomPath.test(url.pathname)) {
      location.assign(url.origin + url.pathname)
      return
    }
  } catch {}
  report(new Error('Paste a valid invitation link from this Afterglow server.'))
}
$('choose').onclick = $('match').onclick = () => $('file').click()

async function loadMetadata(player, file, signal) {
  signal?.throwIfAborted()
  let timer
  let abort
  try {
    await new Promise((resolve, reject) => {
      abort = () => reject(signal.reason)
      signal?.addEventListener('abort', abort, { once: true })
      timer = setTimeout(() => reject(new Error('Opening the movie timed out. Retry from the saved copy.')), 20000)
      player.onloadedmetadata = resolve
      player.onerror = () => reject(new Error('This browser cannot play the file. Try an H.264 MP4.'))
      player.src = typeof file === 'string' ? file : URL.createObjectURL(file)
    })
    if (!player.videoWidth || !Number.isFinite(player.duration)) throw new Error('Choose a playable video file.')
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
    player.onloadedmetadata = player.onerror = null
  }
}

function release(player) {
  URL.revokeObjectURL(player.src)
  player.removeAttribute('src')
  player.load()
}

async function checkVideo(file) {
  if (!file.size || file.size > 8 * 1024 ** 3) throw new Error('Choose a movie between 1 byte and 8 GiB.')
  const probe = document.createElement('video')
  probe.preload = 'metadata'
  try {
    await loadMetadata(probe, file)
  } finally {
    release(probe)
  }
}
$('file').onchange = async () => {
  const file = $('file').files[0]
  $('file').value = ''
  if (!file) return
  $('error').textContent = $('message').textContent = ''
  $('choose').disabled = $('match').disabled = $('close').disabled = true
  dialog.oncancel = e => e.preventDefault()
  const status = room ? $('message') : $('checking')
  try {
    await checkVideo(file)
    const metadata = await describe(file, value => {
      status.textContent = 'Checking movie · ' + percent(value)
    })
    status.textContent = ''
    if (!id) {
      const created = await api('', { client, ...metadata, localOnly: $('localOnly').checked })
      id = created.id
      history.replaceState(null, '', '/r/' + id)
      dialog.close()
      await enter()
      if (ready) return
    }
    const matchesVariant = room.role === 'guest' && metadata.digest === room.variant?.digest
    if (!matchesVariant && metadata.digest !== room.movie.digest) throw new Error('That file differs from the host’s movie. Choose the identical copy.')
    await attach(file)
    if (room.role === 'host' && !room.movie.localOnly && room.movie.uploaded < file.size) startTransfer()
  } catch (error) {
    status.textContent = ''
    report(error)
  } finally {
    $('choose').disabled = $('match').disabled = $('close').disabled = false
    dialog.oncancel = null
  }
}

async function attach(file, signal) {
  try {
    await loadMetadata(video, file, signal)
  } catch (error) {
    release(video)
    throw error
  }
  $('transfer').hidden = true
  localFile = file
  $('seek').max = video.duration
  $('duration').textContent = clock(video.duration)
  ready = true
  sync = createSync(video, {
    send: command => api('/control', command),
    onBlocked: blocked => { $('unlock').hidden = !blocked }
  })
  render()
  void poll()
  video.onerror = () => {
    ready = false
    sync?.destroy()
    sync = null
    render()
    report(new Error('Playback failed. Try a compatible MP4 file.'))
  }
}

function renderCompression(host, available) {
  const state = room.encoding
  const canEncode = host && config.optimize && available
  const variant = room.variant
  $('compression').hidden = !canEncode && !(state && !host && !windowsGuest && !ready && !transfer)
  $('optimize').hidden = Boolean(transfer) || (host ? !canEncode || Boolean(state) : !variant)
  $('optimize').textContent = host ? 'Prepare AV1' : 'Download AV1'
  let description = 'Save a smaller copy on this Mac for future rooms. This uses the first audio track and omits subtitles.'
  if (variant) {
    description = size(variant.size) + ' · ' + percent(1 - variant.size / room.movie.size) +
      ' smaller · Sample VMAF ' + state.vmaf.toFixed(1) + ' · Saved on this Mac'
    if (!host && !supportsAV1) {
      $('optimize').hidden = true
      description = 'AV1 playback is unavailable here. Choose the original movie.'
    }
  } else if (state?.stage === 'original') {
    description = 'The original gave the better size and quality trade-off.'
  } else if (state?.stage === 'failed') {
    description = 'Compression failed. The original is available.'
  } else if (state) {
    description = (state.stage === 'encoding' ? 'Encoding AV1 · ' : 'Checking scene quality · ') + percent(state.progress)
  }
  $('estimate').textContent = description
}

function render() {
  const host = room.role === 'host'
  const partner = host ? room.guest : room.host
  const available = room.movie.uploaded === room.movie.size
  $('sharing').hidden = host || !room.reports || room.movie.localOnly || ended
  $('bond').hidden = windowsGuest || host || !available || ready || Boolean(transfer) || ended
  $('smallTicket').hidden = !room.variant
  renderCompression(host, available)
  renderRoutes(host, available)
  const together = partner.ready && partner.online && room[room.role].ready
  $('connection').textContent = ended ? 'Room closed' : online ? 'Private room · ' + (host ? 'Host' : 'Guest') : 'Offline · Reconnecting…'
  $('title').textContent = displayName(room.movie)
  $('invite').hidden = !host || ended
  $('cleanup').hidden = host ? ended : room.movie.localOnly
  $('cleanup').textContent = host ? 'End room' : 'Clear download'
  $('me').textContent = 'You · ' + (ready ? 'Ready' : 'Preparing')
  $('other').textContent = (host ? 'Guest' : 'Host') + ' · ' + (!partner.online ? 'Away' :
    partner.ready ? 'Ready' : partner.progress === 1 ? 'Waiting for player' : 'Preparing ' + percent(partner.progress))
  $('hint').textContent = !online ? 'Shared controls offline' : !partner.online ? 'Waiting for ' + (host ? 'guest' : 'host') :
    !together ? 'Waiting for both copies' : room.playback.playing && video.paused && !video.ended ? 'Starting together…' : 'Both ready'
  $('waiting').hidden = ready
  $('controls').hidden = !ready
  $('stage').textContent = host ? 'Select your movie again' : 'Get your copy'
  $('detail').textContent = size(room.movie.size) + ' · ' + (room.movie.localOnly ? 'Choose the identical file on your device.' : host ? 'Choose the original file to resume.' :
    available ? 'Download here or use the same file on your device.' : 'Host upload ' + percent(room.movie.uploaded / room.movie.size))
  $('fetch').hidden = host || room.movie.localOnly || !$('transfer').hidden
  $('fetch').disabled = !available || !online
  $('match').hidden = !host && Boolean(transfer)
  if (windowsGuest && !host && !room.movie.localOnly && !ready) {
    const source = preferredCopy()
    $('stage').textContent = transfer ? 'Preparing your movie…' : !available ? 'Waiting for the movie' : 'Watch together'
    $('detail').textContent = !available ? 'Host upload ' + percent(room.movie.uploaded / room.movie.size) :
      transfer ? 'Keep this tab open. Playback will be available when the download finishes.' :
      'Save ' + size(source.size) + ' in this browser for smooth playback.'
    $('fetch').classList.add('primary')
    $('match').classList.remove('primary')
    $('fetch').textContent = 'Download & watch'
    $('fetch').hidden = !available || !$('transfer').hidden
    $('original').hidden = !source.variant || $('fetch').hidden
  }
  $('play').disabled = busy || !online || (!together && video.paused)
  $('seek').disabled = !online || busy || (!together && video.paused)
  $('play').textContent = video.ended ? 'Replay' : video.paused ? 'Play' : 'Pause'
}

let polling = false
let nextPoll
let refreshRequested = false
async function poll() {
  if (ended) return
  if (polling) {
    refreshRequested = true
    return
  }
  clearTimeout(nextPoll)
  refreshRequested = false
  polling = true
  try {
    if (room[room.role].ready !== ready || room[room.role].progress !== progress) {
      await api('/status', { ready, progress })
    }
    const sent = Date.now()
    room = await api('')
    if (room.role === 'host' && window.RTCPeerConnection) {
      try { peer.update(room) } catch { peer.close() }
    }
    online = true
    sync?.update(room, sent, Date.now())
  } catch (error) {
    online = false
    if (error.status === 404) {
      ended = true
      reporter.clear()
      peer.close()
      transfer?.abort()
      report(error)
    }
  }
  render()
  polling = false
  const delay = refreshRequested ? 0 : config.remote === undefined ? 850 : 1800
  if (!ended) nextPoll = setTimeout(poll, delay)
}

async function listen() {
  while (!ended) {
    try {
      const revision = room.playback.revision
      const update = await api('/live?revision=' + revision, undefined, 'GET', 27000)
      if (update.revision !== revision) {
        await poll()
        if (room.playback.revision === revision) await new Promise(resolve => setTimeout(resolve, 300))
      }
    } catch (error) {
      if (error.status === 404) return
      await new Promise(resolve => setTimeout(resolve, 2500))
    }
  }
}

async function enter() {
  $('home').hidden = true
  $('room').hidden = false
  document.body.classList.add('watching')
  room = await api('/join', {})
  if (room.role === 'host' && 'inviteOrigin' in config) {
    const observer = setInterval(() => {
      if (ended) clearInterval(observer)
      else void refreshInvite()
    }, 30000)
  }
  if (config.remote) localStorage.setItem('guest-' + id, client)
  online = true
  render()
  if (config.remote !== undefined) void listen()
  if (room.role === 'host' && config.library && room.movie.uploaded === room.movie.size && !room.movie.localOnly) {
    try { await attach(movieUrl(room.movie)) }
    catch (error) { report(error); void poll() }
    return
  }
  let saved = sessionStorage.getItem('download-' + id)
  if (room.role === 'guest' && !saved && !room.movie.localOnly) {
    const copies = await listDownloads().catch(() => [])
    if (copies.some(item => item.digest === room.movie.digest)) saved = 'active'
    else if (supportsAV1 && copies.some(item => item.digest === room.variant?.digest)) saved = 'av1'
  }
  if (room.role === 'guest' && saved && !localFile) {
    // Give a verified cache hit time to restore playback before clearing readiness.
    nextPoll = setTimeout(poll, 500)
    startTransfer(saved === 'av1')
  } else void poll()
}

let smaller = false
let originalOnly = false
function preferredCopy() {
  return windowsGuest && supportsAV1 && room.variant && !originalOnly ? room.variant : room.movie
}
async function startTransfer(useVariant = false) {
  if (transfer) return
  const host = room.role === 'host'
  smaller = Boolean(useVariant && room.variant && !host)
  const source = smaller ? room.variant : room.movie
  const controller = new AbortController()
  transfer = controller
  $('message').textContent = ''
  $('transfer').hidden = false
  $('pauseTransfer').textContent = 'Pause'
  render()
  function update(value, speed) {
    progress = value
    const timing = speed?.etaSeconds > 0
      ? ' · ' + (speed.bytesPerSecond * 8 / 1e6).toFixed(2) + ' Mbps · ' + clock(speed.etaSeconds) + ' left' : ''
    $('label').textContent = (host ? 'Uploading ' : 'Downloading ') + percent(value) + ' · ' + size(source.size) + timing
    if (!host && value === 1) $('label').textContent = 'Verifying saved movie…'
    document.querySelector('progress').value = value
  }
  update(progress)
  try {
    const snapshot = { ...room, client, onReport: shareReport, get apiOrigin() { return apiOrigin },
      movie: { ...source, title: room.movie.title, year: room.movie.year } }
    if (host) {
      await upload(snapshot, localFile, controller.signal, update)
    } else {
      sessionStorage.setItem('download-' + id, smaller ? 'av1' : 'active')
      snapshot.onRoute = route => { $('routeStatus').textContent = 'Download via ' + route }
      if (room.direct && $('usePeer').checked && window.RTCPeerConnection) {
        snapshot.connectDirect = () => {
          $('routeStatus').textContent = 'Connecting directly…'
          return connectPeer(controller.signal, sendSignal, () => room.answer)
        }
      }
      const movie = await download(snapshot, controller.signal, update)
      $('label').textContent = 'Opening movie…'
      await measure('open', movie.size, shareReport).run(() => attach(movie, controller.signal))
    }
    $('transfer').hidden = true
  } catch (error) {
    if (!controller.signal.aborted) {
      report(error.name === 'QuotaExceededError'
        ? new Error('Browser storage is full. Free space and resume in this tab, or choose a local copy.')
        : error)
      if (smaller) {
        originalOnly = true
        sessionStorage.removeItem('download-' + id)
        $('transfer').hidden = true
      }
    }
    $('pauseTransfer').textContent = progress === 1 ? 'Retry playback' : 'Resume'
    $('label').textContent = progress === 1 ? 'Playback unavailable' : 'Paused · ' + percent(progress)
  } finally {
    transfer = null
    render()
  }
}

$('pauseTransfer').onclick = () => {
  if (transfer) {
    sessionStorage.removeItem('download-' + id)
    transfer.abort()
  } else startTransfer(smaller)
}
$('fetch').onclick = () => startTransfer(preferredCopy().variant === 'av1')
$('original').onclick = () => startTransfer()
function saveTicket(movie) {
  const { size, digest, variant } = movie
  const ticket = JSON.stringify({ origin: apiOrigin || location.origin, id, client, size, digest, variant })
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([ticket], { type: 'application/json' }))
  link.download = 'ticket.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}
$('ticket').onclick = () => saveTicket(room.movie)
$('smallTicket').onclick = () => saveTicket(room.variant)
$('optimize').onclick = async () => {
  if (room.role === 'guest') return startTransfer(true)
  $('optimize').disabled = true
  try {
    room.encoding = await api('/optimize', {})
    render()
  } catch (error) { report(error) }
  finally { $('optimize').disabled = false }
}
async function refreshInvite() {
  const current = await readConfig().catch(() => null)
  if (!current || current.remote || (current.inviteOrigin === null && !lobby)) {
    report(new Error('Guest link unavailable. Try again when the tunnel connects.'))
    return false
  }
  if (current.inviteOrigin !== config.inviteOrigin) {
    config.inviteOrigin = current.inviteOrigin
    $('message').textContent = current.inviteOrigin
      ? 'Reconnected. Your guest can reopen the same invite.'
      : 'Reconnecting. Your invite will stay the same.'
  }
  return true
}
$('invite').onclick = async () => {
  if (!await refreshInvite()) return
  const link = invitation(config, id)
  try {
    await navigator.clipboard.writeText(link)
    $('message').textContent = !('inviteOrigin' in config) && ['127.0.0.1', 'localhost'].includes(location.hostname)
      ? 'Link copied. This local server is reachable only on this computer.'
      : 'Invite link copied.'
  } catch {
    $('message').textContent = link
  }
}
$('leave').onclick = () => location.assign(home)
$('cleanup').onclick = () => {
  const host = room.role === 'host'
  $('confirmTitle').textContent = host ? 'End this room?' : 'Clear download?'
  $('confirmBody').textContent = host ? 'This closes the room for both viewers. Completed library movies stay saved.' :
    'This removes the saved chunks from this browser and leaves the room.'
  $('confirmAction').textContent = $('cleanup').textContent
  show('confirm')
}
$('confirmAction').onclick = async () => {
  $('confirmAction').disabled = true
  try {
    transfer?.abort()
    if (room.role === 'host') await api('', undefined, 'DELETE')
    else {
      await removeDownload(smaller && room.variant ? room.variant.digest : room.movie.digest)
      await clearDownload(id)
      sessionStorage.removeItem('download-' + id)
    }
    location.replace(home)
  } catch (error) {
    report(error)
  } finally {
    $('confirmAction').disabled = false
  }
}

async function control(playing, position) {
  if (busy || !sync) return
  busy = true
  render()
  try {
    if (playing && video.paused) await sync.unlock()
    room.playback = await sync.control(playing, position)
  } catch (error) {
    report(error)
  } finally {
    busy = false
    render()
  }
}
$('play').onclick = () => control(video.paused, video.ended ? 0 : video.currentTime)
$('unlock').onclick = () => sync.unlock()
$('seek').oninput = () => { seeking = true }
$('seek').onchange = () => {
  seeking = false
  control(!video.paused, $('seek').valueAsNumber)
}
video.ontimeupdate = () => {
  if (!seeking) $('seek').value = video.currentTime
  $('time').textContent = clock(video.currentTime)
}
function revealControls() {
  clearTimeout(hideTimer)
  $('screen').classList.remove('idle')
  if (!video.paused) hideTimer = setTimeout(() => {
    if ($('controls').contains(document.activeElement) && !document.activeElement.matches(':focus-visible')) {
      document.activeElement.blur()
    }
    $('screen').classList.add('idle')
  }, 3000)
}
$('screen').onpointermove = $('screen').onpointerdown = revealControls
video.onplay = video.onpause = video.onended = () => {
  revealControls()
  render()
}
$('mute').onclick = () => {
  video.muted = !video.muted
  $('mute').textContent = video.muted ? 'Unmute' : 'Mute'
}
$('full').onclick = async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen()
    else if ($('screen').requestFullscreen) await $('screen').requestFullscreen()
    else video.webkitEnterFullscreen()
  } catch (error) { report(error) }
}
document.onfullscreenchange = () => {
  $('full').textContent = document.fullscreenElement ? 'Exit full screen' : 'Full screen'
}

if (id) {
  enter().catch(error => {
    $('title').textContent = 'Room unavailable'
    $('connection').textContent = 'Could not join'
    $('screen').hidden = $('viewers').hidden = true
    report(error)
  })
} else {
  $('home').hidden = false
  setupShelf(config, client, show)
}
