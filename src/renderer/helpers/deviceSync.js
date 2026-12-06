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

async function transformBytes(bytes, Transform, maxOutput = Number.POSITIVE_INFINITY) {
  const stream = new Transform('deflate')
  const writer = stream.writable.getWriter()
  const writePromise = (async () => {
    await writer.write(bytes)
    await writer.close()
  })()
  const reader = stream.readable.getReader()
  const chunks = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxOutput) {
      await reader.cancel()
      throw new Error('The pairing description expands beyond the allowed size.')
    }
    chunks.push(value)
  }
  await writePromise
  const output = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.byteLength
  }
  return output
}

export async function createPairingCode(kind, secret, description) {
  const raw = encoder.encode(JSON.stringify({
    type: kind,
    sdp: description.sdp
  }))
  let payload = raw
  let prefix = 'j'

  if (typeof CompressionStream === 'function') {
    try {
      const compressed = await transformBytes(raw, CompressionStream)
      if (compressed.length < raw.length) {
        payload = compressed
        prefix = 'z'
      }
    } catch {
      // Uncompressed pairing codes remain supported on older WebViews.
    }
  }

  return 'tubora2.' + kind + '.' + secret + '.' + prefix + encodeBase64Url(payload)
}

export async function parsePairingCode(code, expectedKind) {
  const parts = code.trim().split('.')
  if (parts.length !== 4 || parts[0] !== 'tubora2' ||
      !['offer', 'answer'].includes(parts[1]) ||
      (expectedKind && parts[1] !== expectedKind)) {
    throw new Error('That is not a valid Tubora device pairing QR or code.')
  }

  const [, kind, secret, encoded] = parts
  if (encoded.length > 100_000 || !/^[A-Za-z0-9_-]{43}$/u.test(secret) ||
      decodeBase64Url(secret).length !== 32 ||
      !/^[jz][A-Za-z0-9_-]+$/u.test(encoded)) {
    throw new Error('The pairing code is incomplete or invalid.')
  }

  let bytes = decodeBase64Url(encoded.slice(1))
  if (encoded[0] === 'z') {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('This Tubora version cannot read compressed pairing codes. Update Tubora on both devices.')
    }
    bytes = await transformBytes(bytes, DecompressionStream, 64 * 1024)
  }

  if (bytes.length > 64 * 1024) {
    throw new Error('The pairing description is too large.')
  }

  let description
  try {
    description = JSON.parse(decoder.decode(bytes))
  } catch {
    throw new Error('The pairing code contains invalid connection details.')
  }

  if (description.type !== kind || typeof description.sdp !== 'string' ||
      !description.sdp.startsWith('v=0')) {
    throw new Error('The pairing code contains an invalid WebRTC description.')
  }

  return { kind, secret, description: { type: kind, sdp: description.sdp } }
}

async function waitForIceGathering(peer) {
  if (peer.iceGatheringState === 'complete') return
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup()
      reject(new Error('Network discovery took too long. Check your connection and try pairing again.'))
    }, 25_000)
    const cleanup = () => {
      clearTimeout(timeout)
      peer.removeEventListener('icegatheringstatechange', onStateChange)
    }
    const onStateChange = () => {
      if (peer.iceGatheringState === 'complete') {
        cleanup()
        resolve()
      }
    }
    peer.addEventListener('icegatheringstatechange', onStateChange)
    onStateChange()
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
 * Establishes a peer-to-peer encrypted library transfer using an offline QR/code
 * offer and answer exchange. No signalling server is contacted.
 *
 * @param {{
 *   role: 'host' | 'guest',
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
  const role = options.role
  if (!['host', 'guest'].includes(role)) {
    throw new Error('Choose whether this device is creating or joining a pairing.')
  }

  const parsedOffer = role === 'guest'
    ? await parsePairingCode(options.pairingCode || '', 'offer')
    : null
  const secret = role === 'host'
    ? encodeBase64Url(randomBytes(32))
    : parsedOffer.secret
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
  let channel
  let sendingSnapshot = false
  let sendQueue = Promise.resolve()
  let currentTransfer = null
  let snapshotQueuedOrSending = false
  const transfers = new Map()
  const pendingAcks = new Map()
  const status = (message) => options.onStatus?.(message)

  async function sendSnapshot(dataChannel) {
    if (sendingSnapshot) throw new Error('A device library transfer is already in progress.')
    if (dataChannel?.readyState !== 'open') throw new Error('The secure device connection is not ready.')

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
      let resolveCompletion
      let rejectCompletion
      const completion = new Promise((resolve, reject) => {
        resolveCompletion = resolve
        rejectCompletion = reject
      })
      const completionTimer = setTimeout(() => {
        pendingAcks.delete(transferId)
        rejectCompletion(new Error('The other device did not confirm the library merge in time.'))
      }, 120_000)
      pendingAcks.set(transferId, {
        resolve: () => {
          clearTimeout(completionTimer)
          resolveCompletion()
        },
        reject: error => {
          clearTimeout(completionTimer)
          rejectCompletion(error)
        }
      })
      status('Encrypting and sending this device library…')

      try {
        for (let index = 0; index < count; index += 1) {
          if (dataChannel.readyState !== 'open') throw new Error('The device connection closed during transfer.')
          const part = bytes.slice(index * CHUNK_SIZE, Math.min((index + 1) * CHUNK_SIZE, bytes.byteLength))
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
        await completion
      } catch (error) {
        const pending = pendingAcks.get(transferId)
        if (pending) {
          clearTimeout(completionTimer)
          pendingAcks.delete(transferId)
        }
        throw error
      }
    } finally {
      sendingSnapshot = false
    }
  }

  async function receiveChunk(message) {
    if (typeof message.transferId !== 'string' ||
        !Number.isInteger(message.index) ||
        !Number.isInteger(message.count) ||
        message.count < 1 || message.count > MAX_CHUNKS ||
        message.index < 0 || message.index >= message.count) {
      throw new Error('The other device sent an invalid transfer chunk.')
    }
    if (typeof message.iv !== 'string' || message.iv.length !== 16 ||
        typeof message.data !== 'string' ||
        message.data.length > Math.ceil(((CHUNK_SIZE + 16) * 4) / 3)) {
      throw new Error('The other device sent an oversized or malformed transfer chunk.')
    }

    let transfer = transfers.get(message.transferId)
    if (!transfer) {
      if (transfers.size > 0) throw new Error('A second library transfer arrived before the first one finished.')
      transfer = { count: message.count, chunks: new Map() }
      transfers.set(message.transferId, transfer)
    }
    if (transfer.count !== message.count || transfer.chunks.has(message.index)) return

    const iv = decodeBase64Url(message.iv)
    const encrypted = decodeBase64Url(message.data)
    if (iv.byteLength !== 12 || encrypted.byteLength < 16 ||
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
      if (totalBytes > MAX_TRANSFER_BYTES) throw new Error('The incoming library exceeds the 25 MB transfer limit.')
      ordered.push(chunk)
    }

    const combined = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of ordered) {
      combined.set(chunk, offset)
      offset += chunk.byteLength
    }
    try {
      const snapshot = JSON.parse(decoder.decode(combined))
      await options.applySnapshot(snapshot)
      transfers.delete(message.transferId)
      if (channel?.readyState === 'open') {
        channel.send(JSON.stringify({ type: 'complete', transferId: message.transferId }))
      }
      status('Library merged successfully. Reload Tubora to see all imported changes.')
    } catch (error) {
      transfers.delete(message.transferId)
      if (channel?.readyState === 'open') {
        channel.send(JSON.stringify({
          type: 'transfer-error',
          transferId: message.transferId,
          error: error instanceof Error ? error.message.slice(0, 500) : 'The library could not be merged.'
        }))
      }
      throw error
    }
  }

  function queueSnapshot(dataChannel) {
    if (snapshotQueuedOrSending) return currentTransfer
    snapshotQueuedOrSending = true
    const queuedTransfer = sendQueue.then(() => sendSnapshot(dataChannel))
    currentTransfer = queuedTransfer
    sendQueue = queuedTransfer.catch(() => {}).finally(() => {
      snapshotQueuedOrSending = false
      currentTransfer = null
    })
    return queuedTransfer
  }

  function configureDataChannel(dataChannel) {
    channel = dataChannel
    channel.onopen = () => {
      status('Direct device connection established securely. Syncing libraries…')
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
          receiveChunk(message).catch(error => {
            if (typeof message.transferId === 'string') transfers.delete(message.transferId)
            if (typeof message.transferId === 'string' && channel?.readyState === 'open') {
              channel.send(JSON.stringify({
                type: 'transfer-error',
                transferId: message.transferId,
                error: error instanceof Error ? error.message.slice(0, 500) : 'The incoming library transfer failed.'
              }))
            }
            status(error.message)
          })
        } else if (message.type === 'sync-request') {
          queueSnapshot(channel).catch(error => status(error.message))
        } else if (message.type === 'complete' && typeof message.transferId === 'string') {
          const pending = pendingAcks.get(message.transferId)
          if (pending) {
            pendingAcks.delete(message.transferId)
            pending.resolve()
          }
          status('The other device finished importing its library.')
        } else if (message.type === 'transfer-error' && typeof message.transferId === 'string') {
          const pending = pendingAcks.get(message.transferId)
          if (pending) {
            pendingAcks.delete(message.transferId)
            pending.reject(new Error(typeof message.error === 'string'
              ? message.error
              : 'The other device could not merge the library.'))
          }
          status(typeof message.error === 'string' ? message.error : 'The other device could not merge the library.')
        }
      } catch {
        status('Received an invalid device transfer message.')
      }
    }
    channel.onerror = () => status('The encrypted device channel reported an error.')
    channel.onclose = () => {
      for (const [transferId, pending] of pendingAcks) {
        pending.reject(new Error('The device connection closed before the library merge was confirmed.'))
        pendingAcks.delete(transferId)
      }
      status('The device data channel closed.')
    }
  }

  peer.onconnectionstatechange = () => {
    if (peer.connectionState === 'connected') {
      status('Direct device connection established securely.')
    } else if (peer.connectionState === 'failed') {
      status('A direct connection could not be established. This network may require optional TURN configuration.')
    } else if (peer.connectionState === 'disconnected') {
      status('Device connection interrupted.')
    }
  }

  try {
    if (role === 'host') {
      configureDataChannel(peer.createDataChannel('tubora-library-sync', { ordered: true }))
      const offer = await peer.createOffer()
      await peer.setLocalDescription(offer)
      status('Preparing direct connection QR code…')
      await waitForIceGathering(peer)
    } else {
      peer.ondatachannel = event => configureDataChannel(event.channel)
      await peer.setRemoteDescription(new RTCSessionDescription(parsedOffer.description))
      const answer = await peer.createAnswer()
      await peer.setLocalDescription(answer)
      status('Preparing response QR code…')
      await waitForIceGathering(peer)
    }
  } catch (error) {
    peer.close()
    throw error
  }

  const description = peer.localDescription
  const pairingCode = await createPairingCode(role === 'host' ? 'offer' : 'answer', secret, description)

  return {
    pairingCode,
    acceptPairingCode: async (code) => {
      if (role !== 'host') throw new Error('Only the device that created the offer can accept the response code.')
      if (peer.signalingState !== 'have-local-offer') {
        throw new Error('This pairing offer is no longer waiting for a response.')
      }
      const parsedAnswer = await parsePairingCode(code, 'answer')
      if (parsedAnswer.secret !== secret) {
        throw new Error('That response belongs to a different Tubora pairing. Scan the response from the device you started with.')
      }
      await peer.setRemoteDescription(new RTCSessionDescription(parsedAnswer.description))
      status('Response accepted. Connecting the two devices directly…')
    },
    syncNow() {
      if (channel?.readyState !== 'open') {
        return Promise.reject(new Error('The secure device connection is not ready yet.'))
      }
      channel.send(JSON.stringify({ type: 'sync-request' }))
      status('Manual sync started. Sending your library and requesting the other device’s latest changes…')
      return queueSnapshot(channel)
    },
    disconnect() {
      channel?.close()
      peer.close()
      status('Device pairing disconnected.')
    }
  }
}
