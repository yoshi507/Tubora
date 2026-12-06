import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createPairingCode,
  mergePlaylistRecord,
  mergeProfileRecord,
  parsePairingCode
} from '../src/renderer/helpers/deviceSync.js'
import qrcode from '../src/renderer/helpers/qrcode-generator.mjs'

const secret = 'A'.repeat(43)
const description = {
  type: 'offer',
  sdp: 'v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n'
}

test('encodes and parses a direct WebRTC offer code', async () => {
  const code = await createPairingCode('offer', secret, description)
  const parsed = await parsePairingCode(code, 'offer')
  assert.equal(parsed.kind, 'offer')
  assert.equal(parsed.secret, secret)
  assert.deepEqual(parsed.description, description)
})

test('encodes and parses a direct WebRTC answer code', async () => {
  const answer = { ...description, type: 'answer' }
  const code = await createPairingCode('answer', secret, answer)
  const parsed = await parsePairingCode(code, 'answer')
  assert.equal(parsed.kind, 'answer')
  assert.equal(parsed.secret, secret)
  assert.deepEqual(parsed.description, answer)
})

test('compresses larger ICE descriptions so they fit more easily in QR codes', async () => {
  const longDescription = {
    type: 'offer',
    sdp: 'v=0\r\n' + Array.from({ length: 60 }, (_, index) => {
      return 'a=candidate:1 1 UDP 2122260223 192.168.1.' +
        (index % 200 + 1) + ' ' + (5000 + index) + ' typ host'
    }).join('\r\n')
  }
  const code = await createPairingCode('offer', secret, longDescription)
  assert.match(code, /^tubora2\.offer\.[A-Za-z0-9_-]{43}\.z/u)
  const qr = qrcode(0, 'M')
  qr.addData(code)
  qr.make()
  assert.match(qr.createSvgTag(5, 4, 'Tubora direct pairing'), /<svg/u)
  const parsed = await parsePairingCode(code, 'offer')
  assert.deepEqual(parsed.description, longDescription)
})

test('rejects malformed, wrong-role and legacy relay pairing codes', async () => {
  await assert.rejects(parsePairingCode('not-a-pairing-code'), /valid Tubora device pairing/)
  await assert.rejects(parsePairingCode('tubora1.12345678901234567890.A'), /valid Tubora device pairing/)
  const offer = await createPairingCode('offer', secret, description)
  await assert.rejects(parsePairingCode(offer, 'answer'), /valid Tubora device pairing/)
})

test('rejects a damaged WebRTC description', async () => {
  const offer = await createPairingCode('offer', secret, description)
  const damaged = offer.slice(0, -3) + '!!!'
  await assert.rejects(parsePairingCode(damaged, 'offer'))
})

test('merges subscriptions from both devices and prefers the newer profile fields', () => {
  const local = {
    _id: 'main',
    name: 'Local name',
    subscriptions: [
      { id: 'channel-a', name: 'Local A' },
      { id: 'channel-shared', name: 'Local shared' }
    ]
  }
  const incoming = {
    _id: 'main',
    name: 'Incoming name',
    subscriptions: [
      { id: 'channel-shared', name: 'Incoming shared' },
      { id: 'channel-b', name: 'Incoming B' }
    ]
  }

  const merged = mergeProfileRecord(local, incoming, true)
  assert.equal(merged.name, 'Incoming name')
  assert.deepEqual(merged.subscriptions, [
    { id: 'channel-a', name: 'Local A' },
    { id: 'channel-shared', name: 'Incoming shared' },
    { id: 'channel-b', name: 'Incoming B' }
  ])
})

test('merges playlist additions without duplicating videos', () => {
  const local = {
    _id: 'favorites',
    playlistName: 'Local title',
    videos: [{ videoId: 'video-a' }, { videoId: 'video-shared', title: 'Local copy' }]
  }
  const incoming = {
    _id: 'favorites',
    playlistName: 'Incoming title',
    videos: [{ videoId: 'video-shared', title: 'Incoming copy' }, { videoId: 'video-b' }]
  }

  const merged = mergePlaylistRecord(local, incoming, true)
  assert.equal(merged.playlistName, 'Incoming title')
  assert.deepEqual(merged.videos, [
    { videoId: 'video-shared', title: 'Incoming copy' },
    { videoId: 'video-b' },
    { videoId: 'video-a' }
  ])
})

test('renders a direct pairing payload as a QR code', async () => {
  const code = await createPairingCode('offer', secret, description)
  const qr = qrcode(0, 'M')
  qr.addData(code)
  qr.make()
  assert.ok(qr.getModuleCount() >= 21)
  assert.match(qr.createSvgTag(5, 4, 'Tubora direct pairing'), /<svg/u)
})
