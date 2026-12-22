export const lobby = 'https://deswandy.github.io/afterglow-invite/'

export function invitation(config, room, origin = location.origin) {
  if (lobby && 'inviteOrigin' in config) return lobby + '#' + room
  return (config.inviteOrigin || origin) + '/r/' + room
}

export function guestIdentity(room) {
  const params = new URLSearchParams(location.hash.slice(1))
  const incoming = params.get('guest')
  if (incoming) history.replaceState(null, '', location.pathname)
  const saved = localStorage.getItem('guest-' + room)
  if (saved) return saved
  if (/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(incoming)) return incoming
  return crypto.randomUUID()
}

export async function findHost() {
  for (const url of ['https://api.github.com/repos/Deswandy/afterglow-invite/contents/route.json', './route.json']) {
    try {
      const response = await fetch(url + '?lookup=' + Math.floor(Date.now() / 15000), {
        headers: { Accept: 'application/vnd.github.raw+json' },
        cache: 'no-store', signal: AbortSignal.timeout(6000)
      })
      if (!response.ok) continue
      const { origin } = await response.json()
      if (typeof origin === 'string' && /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(origin)) return origin
    } catch {}
  }
  throw new Error('Could not reach the host. Try this invitation again shortly.')
}
