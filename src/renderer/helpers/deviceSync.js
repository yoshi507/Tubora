const encoder = new TextEncoder()
const decoder = new TextDecoder()
const CHUNK_SIZE = 24 * 1024
const MAX_TRANSFER_BYTES = 25 * 1024 * 1024
const MAX_CHUNKS = Math.ceil(MAX_TRANSFER_BYTES / CHUNK_SIZE)

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function mergeProfileRecord(localProfile, incomingProfile, incomingWins) {
  const preferred = incomingWins ? incomingProfile : localProfile
  const fallback = incomingWins ? localProfile : incomingProfile
  const subscriptions = new Map()

  for (const channel of Array.isArray(fallback.subscriptions) ? fallback.subscriptions : []) {
    if (isPlainRecord(channel) && typeof channel.id === 'string') {
      subscriptions.set(channel.id, channel)
    }
  }

  for (const channel of Array.isArray(preferred.subscriptions) ? preferred.subscriptions : []) {
    if (isPlainRecord(channel) && typeof channel.id === 'string') {
      subscriptions.set(channel.id, channel)
    }
  }

  return {
    ...fallback,
    ...preferred,
    subscriptions: [...subscriptions.values()]
  }
}

export function mergePlaylistRecord(localPlaylist, incomingPlaylist, incomingWins) {
  const preferred = incomingWins ? incomingPlaylist : localPlaylist
  const fallback = incomingWins ? localPlaylist : incomingPlaylist
  const videos = []
  const videoIds = new Set()

  for (const video of Array.isArray(preferred.videos) ? preferred.videos : []) {
    if (!isPlainRecord(video) || typeof video.videoId !== 'string' || videoIds.has(video.videoId)) {
      continue
    }
    videos.push(video)
    videoIds.add(video.videoId)
  }

  for (const video of Array.isArray(fallback.videos) ? fallback.videos : []) {
    if (!isPlainRecord(video) || typeof video.videoId !== 'string' || videoIds.has(video.videoId)) {
      continue
    }
    videos.push(video)
    videoIds.add(video.videoId)
  }

  return {
    ...fallback,
    ...preferred,
    videos
  }
}

function randomBytes(length) {
  return crypto.getRandomValues(new Uint8Array(length))
}

function encodeBase64Url(bytes) {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)

  return btoa(binary)
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '')
}

function decodeBase64Url(value) {
  const base64 = value.replaceAll('-', '+').replaceAll('_', '/')
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')
  const binary = atob(padded)
  return Uint8Array.from(binary, character => character.charCodeAt(0))
}

function createPairingCode(roomId, secret) {
  return 'tubora1.' + roomId + '.' + secret
}

export function parsePairingCode(code) {
  const parts = code.trim().split('.')
  if (parts.length !== 3 || parts[0] !== 'tubora1') {
    throw new Error('That is not a valid Tubora pairing code.')
  }

  const [, roomId, secret] = parts
  if (!/^[A-Za-z0-9_-]{20,32}$/u.test(roomId) ||
      !/^[A-Za-z0-9_-]{43}$/u.test(secret) ||
      decodeBase64Url(secret).length !== 32) {
    throw new Error('The pairing code is incomplete or invalid.')
  }

  return { roomId, secret }
}

export function validateRelayUrl(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error('Enter a valid WebSocket relay URL.')
  }

  if (!['ws:', 'wss:'].includes(url.protocol)) {
    throw new Error('The relay URL must start with ws:// or wss://.')
  }

  const hostname = url.hostname.replaceAll(/^\[|\]$/gu, '')
  if (url.protocol === 'ws:' && !['localhost', '127.0.0.1', '::1'].includes(hostname)) {
    throw new Error('Use wss:// for a relay outside this device.')
  }

  return url.toString()
}

function connectRelay(url, roomId, role, callbacks) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    let settled = false
    const timeout = setTimeout(() => {
      if (!settled) {
        socket.close()
        reject(new Error('The pairing relay did not respond within 10 seconds.'))
      }
    }, 10_000)

    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({ type: 'join', roomId, role }))
    })

    socket.addEventListener('message', (event) => {
      let message
      try {
        message = JSON.parse(event.data)
      } catch {
        reject(new Error('The relay sent an invalid response.'))
        return
      }

      if (message.type === 'joined' && !settled) {
        settled = true
        clearTimeout(timeout)
        resolve({
          send(payload) {
            if (socket.readyState !== WebSocket.OPEN) {
              throw new Error('The relay connection is closed.')
            }
            socket.send(JSON.stringify(payload))
          },
          close() {
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({ type: 'leave' }))
            }
            socket.close()
          }
        })
      } else if (message.type === 'peer-joined') {
        Promise.resolve(callbacks.onPeerJoined?.()).catch(reject)
      } else if (message.type === 'peer-ready') {
        callbacks.onPeerReady?.()
      } else if (message.type === 'peer-left') {
        callbacks.onPeerLeft?.()
      } else if (message.type === 'signal') {
        Promise.resolve(callbacks.onSignal?.(message.payload)).catch(reject)
      }
    })

    socket.addEventListener('error', () => {
      clearTimeout(timeout)
      if (!settled) reject(new Error('Could not connect to the pairing relay. Check the URL and server.'))
    })

    socket.addEventListener('close', (event) => {
      clearTimeout(timeout)
      if (!settled) {
        reject(new Error(event.reason || 'The pairing relay closed the connection.'))
      } else {
        callbacks.onPeerLeft?.()
      }
    })
  })
}

function waitForChannelBuffer(channel) {
  if (channel.readyState !== 'open') {
    return Promise.reject(new Error('The secure device connection is closed.'))
  }
  if (channel.bufferedAmount < 512 * 1024) return Promise.resolve()

  channel.bufferedAmountLowThreshold = 256 * 1024
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup()
      reject(new Error('The device connection stalled while sending library data.'))
    }, 15_000)
    const cleanup = () => {
      clearTimeout(timeout)
      channel.removeEventListener('bufferedamountlow', onLow)
      channel.removeEventListener('close', onClose)
    }
    const onLow = () => {
      cleanup()
      resolve()
    }
    const onClose = () => {
      cleanup()
      reject(new Error('The device connection closed while sending library data.'))
    }

    channel.addEventListener('bufferedamountlow', onLow)
    channel.addEventListener('close', onClose)
    if (channel.readyState !== 'open') {
      onClose()
    } else if (channel.bufferedAmount < 512 * 1024) {
      onLow()
    }
  })
}

/**
 * @param {{
 *   role: 'host' | 'guest',
 *   relayUrl: string,
 *   pairingCode?: string,
 *   turnUrl?: string,
 *   turnUsername?: string,
 *   turnCredential?: string,
 *   getSnapshot: () => Promise<object>,
 *   applySnapshot: (snapshot: object) => Promise<void>,
 *   onStatus?: (message: string) => void
 * }} options
 */
export async function startDeviceTransfer(options) {
  const relayUrl = validateRelayUrl(options.relayUrl)
  const roomId = options.role === 'host'
    ? encodeBase64Url(randomBytes(18))
    : parsePairingCode(options.pairingCode || '').roomId
  const secret = options.role === 'host'
    ? encodeBase64Url(randomBytes(32))
    : parsePairingCode(options.pairingCode || '').secret
  const key = await crypto.subtle.importKey(
    'raw',
    decodeBase64Url(secret),
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt']
  )

  const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }]
  if (options.turnUrl) {
    if (!/^turns?:[^\s]+$/u.test(options.turnUrl) || !options.turnUsername || !options.turnCredential) {
      throw new Error('Enter a valid TURN URL, username and credential, or leave all TURN fields empty.')
    }
    iceServers.push({
      urls: options.turnUrl,
      username: options.turnUsername,
      credential: options.turnCredential
    })
  }

  const peer = new RTCPeerConnection({ iceServers })

  let relay
  let channel
  let sendingSnapshot = false
  let sendQueue = Promise.resolve()
  let remoteDescriptionReady = false
  const pendingCandidates = []
  const transfers = new Map()

  const status = (message) => options.onStatus?.(message)

  async function sendSnapshot(dataChannel) {
    if (sendingSnapshot) {
      throw new Error('A device library transfer is already in progress.')
    }
    if (dataChannel?.readyState !== 'open') {
      throw new Error('The secure device connection is not ready.')
    }

    sendingSnapshot = true
    try {
      const snapshot = await options.getSnapshot()
      const bytes = encoder.encode(JSON.stringify(snapshot))
      if (bytes.byteLength > MAX_TRANSFER_BYTES) {
        throw new Error('This library is too large for one device transfer (25 MB limit).')
      }

      const count = Math.max(1, Math.ceil(bytes.byteLength / CHUNK_SIZE))
      if (count > MAX_CHUNKS) throw new Error('The device transfer contains too much data.')

      const transferId = encodeBase64Url(randomBytes(9))
      status('Encrypting and sending this device library…')

      for (let index = 0; index < count; index += 1) {
        if (dataChannel.readyState !== 'open') {
          throw new Error('The device connection closed during transfer.')
        }

        const chunkStart = index * CHUNK_SIZE
        const part = bytes.slice(chunkStart, Math.min(chunkStart + CHUNK_SIZE, bytes.byteLength))
        const iv = randomBytes(12)
        const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, part)

        await waitForChannelBuffer(dataChannel)
        dataChannel.send(JSON.stringify({
          type: 'chunk',
          transferId,
          index,
          count,
          iv: encodeBase64Url(iv),
          data: encodeBase64Url(new Uint8Array(encrypted))
        }))
      }

      status('Encrypted library sent. Waiting for the other device to finish merging…')
    } finally {
      sendingSnapshot = false
    }
  }

  async function receiveChunk(message) {
    if (typeof message.transferId !== 'string' ||
        !Number.isInteger(message.index) ||
        !Number.isInteger(message.count) ||
        message.count < 1 ||
        message.count > MAX_CHUNKS ||
        message.index < 0 ||
        message.index >= message.count) {
      throw new Error('The other device sent an invalid transfer chunk.')
    }

    if (typeof message.iv !== 'string' ||
        message.iv.length !== 16 ||
        typeof message.data !== 'string' ||
        message.data.length > Math.ceil(((CHUNK_SIZE + 16) * 4) / 3)) {
      throw new Error('The other device sent an oversized or malformed transfer chunk.')
    }

    let transfer = transfers.get(message.transferId)
    if (!transfer) {
      if (transfers.size > 0) {
        throw new Error('A second library transfer arrived before the first one finished.')
      }
      transfer = { count: message.count, chunks: new Map() }
      transfers.set(message.transferId, transfer)
    }

    if (transfer.count !== message.count || transfer.chunks.has(message.index)) return

    const iv = decodeBase64Url(message.iv)
    const encrypted = decodeBase64Url(message.data)
    if (iv.byteLength !== 12 ||
        encrypted.byteLength < 16 ||
        encrypted.byteLength > CHUNK_SIZE + 16 ||
        (message.index < message.count - 1 && encrypted.byteLength !== CHUNK_SIZE + 16)) {
      throw new Error('The other device sent a transfer chunk with an invalid size.')
    }

    const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, encrypted)
    transfer.chunks.set(message.index, new Uint8Array(decrypted))

    status('Receiving encrypted library (' + transfer.chunks.size + '/' + transfer.count + ')…')

    if (transfer.chunks.size !== transfer.count) return

    let totalBytes = 0
    const ordered = []
    for (let index = 0; index < transfer.count; index += 1) {
      const chunk = transfer.chunks.get(index)
      if (!chunk) return
      totalBytes += chunk.byteLength
      if (totalBytes > MAX_TRANSFER_BYTES) {
        throw new Error('The incoming library exceeds the 25 MB transfer limit.')
      }
      ordered.push(chunk)
    }

    const combined = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of ordered) {
      combined.set(chunk, offset)
      offset += chunk.byteLength
    }

    const snapshot = JSON.parse(decoder.decode(combined))
    await options.applySnapshot(snapshot)
    transfers.delete(message.transferId)
    if (channel?.readyState === 'open') {
      channel.send(JSON.stringify({ type: 'complete' }))
    }
    status('Library merged successfully. Reload Tubora to see all imported changes.')
  }

  function queueSnapshot(dataChannel) {
    const queuedTransfer = sendQueue.then(() => sendSnapshot(dataChannel))
    sendQueue = queuedTransfer.catch(() => {})
    return queuedTransfer
  }

  function configureDataChannel(dataChannel) {
    channel = dataChannel
    channel.onopen = () => {
      status('Devices connected securely. Starting encrypted library transfer…')
      queueSnapshot(channel).catch(error => status(error.message))
    }
    channel.onmessage = (event) => {
      if (typeof event.data !== 'string' || event.data.length > 48 * 1024) {
        status('Received an oversized or invalid device transfer message.')
        return
      }

      try {
        const message = JSON.parse(event.data)
        if (message.type === 'chunk') {
          receiveChunk(message).catch(error => status(error.message))
        } else if (message.type === 'sync-request') {
          queueSnapshot(channel).catch(error => status(error.message))
        } else if (message.type === 'complete') {
          status('The other device finished importing its library.')
        }
      } catch {
        status('Received an invalid device transfer message.')
      }
    }
    channel.onerror = () => status('The encrypted device channel reported an error.')
    channel.onclose = () => status('The device data channel closed.')
  }

  peer.onicecandidate = (event) => {
    if (event.candidate && relay) {
      relay.send({ type: 'signal', payload: { candidate: event.candidate } })
    }
  }

  peer.onconnectionstatechange = () => {
    if (peer.connectionState === 'connected') {
      status('Secure device connection established.')
    } else if (peer.connectionState === 'failed') {
      status('Direct connection failed. This network may require a TURN relay.')
    } else if (peer.connectionState === 'disconnected') {
      status('Device connection interrupted.')
    }
  }

  const onSignal = async (payload) => {
    if (payload.description) {
      await peer.setRemoteDescription(new RTCSessionDescription(payload.description))
      remoteDescriptionReady = true
      if (payload.description.type === 'offer') {
        const answer = await peer.createAnswer()
        await peer.setLocalDescription(answer)
        relay.send({ type: 'signal', payload: { description: peer.localDescription } })
      }
      while (pendingCandidates.length > 0) {
        await peer.addIceCandidate(new RTCIceCandidate(pendingCandidates.shift()))
      }
    } else if (payload.candidate) {
      if (remoteDescriptionReady) {
        await peer.addIceCandidate(new RTCIceCandidate(payload.candidate))
      } else {
        pendingCandidates.push(payload.candidate)
      }
    }
  }

  try {
    relay = await connectRelay(relayUrl, roomId, options.role, {
      onPeerJoined: async () => {
        if (options.role !== 'host') return
        channel = peer.createDataChannel('tubora-library-sync', { ordered: true })
        configureDataChannel(channel)
        const offer = await peer.createOffer()
        await peer.setLocalDescription(offer)
        relay.send({ type: 'signal', payload: { description: peer.localDescription } })
        status('Pairing code accepted. Establishing secure connection…')
      },
      onSignal,
      onPeerLeft: () => status('The other device disconnected.')
    })

    if (options.role === 'guest') {
      peer.ondatachannel = (event) => configureDataChannel(event.channel)
      status('Waiting for the host device to establish the secure connection…')
    } else {
      status('Waiting for the other device to enter the pairing code…')
    }
  } catch (error) {
    peer.close()
    relay?.close()
    throw error
  }

  return {
    pairingCode: options.role === 'host' ? createPairingCode(roomId, secret) : null,
    syncNow() {
      if (channel?.readyState !== 'open') {
        return Promise.reject(new Error('The secure device connection is not ready.'))
      }
      channel.send(JSON.stringify({ type: 'sync-request' }))
      status('Manual sync started. Sending your library and requesting the other device’s latest changes…')
      return queueSnapshot(channel)
    },
    disconnect() {
      channel?.close()
      peer.close()
      relay?.close()
      status('Device pairing disconnected.')
    }
  }
}
