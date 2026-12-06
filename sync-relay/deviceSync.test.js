import assert from 'node:assert/strict'
import test from 'node:test'

import {
  mergePlaylistRecord,
  mergeProfileRecord,
  parsePairingCode,
  validateRelayUrl
} from '../src/renderer/helpers/deviceSync.js'
import qrcode from '../src/renderer/helpers/qrcode-generator.mjs'

test('parses a complete Tubora pairing code', () => {
  const roomId = '123456789012345678901234'
  const secret = 'A'.repeat(43)

  assert.deepEqual(parsePairingCode(`tubora1.${roomId}.${secret}`), { roomId, secret })
})

test('rejects malformed and incomplete pairing codes', () => {
  assert.throws(() => parsePairingCode('not-a-pairing-code'), /valid Tubora pairing code/)
  assert.throws(() => parsePairingCode('tubora1.short.A'), /incomplete or invalid/)
  assert.throws(() => parsePairingCode('tubora1.12345678901234567890.!!!'), /incomplete or invalid/)
})

test('requires secure WebSocket for remote pairing relays', () => {
  assert.equal(validateRelayUrl('wss://relay.example.net'), 'wss://relay.example.net/')
  assert.equal(validateRelayUrl('ws://localhost:8787'), 'ws://localhost:8787/')
  assert.equal(validateRelayUrl('ws://127.0.0.1:8787'), 'ws://127.0.0.1:8787/')
  assert.equal(validateRelayUrl('ws://[::1]:8787'), 'ws://[::1]:8787/')
  assert.throws(() => validateRelayUrl('ws://relay.example.net'), /Use wss/)
  assert.throws(() => validateRelayUrl('https://relay.example.net'), /must start with ws/)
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

test('renders a local QR image for a Tubora pairing code', () => {
  const qr = qrcode(0, 'M')
  qr.addData('tubora1.123456789012345678901234.A'.padEnd(50, 'A'))
  qr.make()

  assert.ok(qr.getModuleCount() >= 21)
  assert.match(qr.createSvgTag(5, 4, 'Tubora pairing code'), /<svg/u)
})
