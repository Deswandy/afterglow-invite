import { tunnelLane } from './paths.js'

function connection() {
  const local = ['127.0.0.1','localhost'].includes(location.hostname)
  return new RTCPeerConnection({ iceServers: local && location.port !== '4190' ? [] : [{ urls:'stun:stun.cloudflare.com:3478' }] })
}
async function gather(pc,desc) {
  await pc.setLocalDescription(desc)
  if (pc.iceGatheringState !== 'complete') await new Promise(resolve => {
    const timer = setTimeout(resolve,2500)
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === 'complete') { clearTimeout(timer); resolve() }
    }
  })
  return pc.localDescription.sdp
}

export async function servePeer(pc, offer, room, client, reply) {
  pc.ondatachannel = ({ channel }) => {
    if (channel.label !== 'movie' || pc.movieChannel) return channel.close()
    pc.movieChannel = channel
    channel.bufferedAmountLowThreshold = 262144
    let sending = false
    channel.onmessage = async event => {
      if (sending) return pc.close()
      sending = true
      try {
        const {start,end,av1} = JSON.parse(event.data)
        const movie = av1 ? room.variant : room.movie
        if (!movie || movie.localOnly || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
            start < 0 || end <= start || end > movie.size || end-start > 4194304) throw new Error()
        // Always read the joined room's bytes. The peer cannot choose a URL or a file.
        const data = await tunnelLane('', { id:room.id, client, movie })(start,end,AbortSignal.timeout(15000))
        for (let i=0;i<data.length;i+=16384) {
          if (channel.bufferedAmount > 1048576) await new Promise((resolve,reject) => {
            const timer = setTimeout(reject,15000)
            channel.onbufferedamountlow = () => { clearTimeout(timer); resolve() }
          })
          channel.send(data.subarray(i,i+16384))
        }
      } catch { pc.close() }
      finally { sending = false }
    }
  }
  await pc.setRemoteDescription({type:'offer',sdp:offer.sdp})
  const sdp = await gather(pc,await pc.createAnswer())
  await reply({type:'answer',token:offer.token,sdp})
}

export function peerHost(send,client) {
  let pc, token
  function close() { pc?.close(); pc = null; token = null }
  return { close, update(room) {
    if (!room.direct || !room.guest.online) return close()
    if (!room.offer || room.offer.token === token) return
    close()
    token = room.offer.token
    const current = pc = connection()
    servePeer(current,room.offer,room,client,send).catch(() => { current.close() })
  } }
}

export async function connectPeer(signal, send, readAnswer) {
  const pc = connection()
  const channel = pc.createDataChannel('movie')
  channel.binaryType = 'arraybuffer'
  const token = crypto.randomUUID()
  const close = () => pc.close()
  signal.addEventListener('abort', close, {once:true})
  try {
    const sdp = await gather(pc, await pc.createOffer())
    signal.throwIfAborted()
    await send({type:'offer',token,sdp})
    const until = performance.now()+10000
    while (channel.readyState !== 'open') {
      signal.throwIfAborted()
      if (performance.now()>until || ['closed','failed'].includes(pc.connectionState)) throw new Error('Direct link unavailable')
      const answer = readAnswer()
      if (!pc.remoteDescription && answer?.token === token) await pc.setRemoteDescription({type:'answer',sdp:answer.sdp})
      await new Promise(resolve=>setTimeout(resolve,100))
    }
    return {close, lane: av1 => (start,end,stop) => new Promise((resolve,reject) => {
      const bytes = new Uint8Array(end-start)
      let count = 0, timer
      const fail = () => { finish(); reject(new Error('Direct transfer interrupted')) }
      function finish() {
        clearTimeout(timer)
        channel.onclose = channel.onmessage = channel.onerror = null
        stop.removeEventListener('abort',fail)
      }
      stop.throwIfAborted()
      stop.addEventListener('abort',fail,{once:true})
      channel.onclose = channel.onerror = fail
      channel.onmessage = ({data}) => {
        if (!(data instanceof ArrayBuffer) || count+data.byteLength>bytes.length) return fail()
        bytes.set(new Uint8Array(data),count)
        count += data.byteLength
        clearTimeout(timer)
        if (count === bytes.length) { finish(); resolve(bytes) }
        else timer = setTimeout(fail,15000)
      }
      timer = setTimeout(fail,15000)
      try { channel.send(JSON.stringify({start,end,av1})) } catch { fail() }
    }) }
  } catch(error) { close(); throw error }
}
