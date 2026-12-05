import assert from 'node:assert/strict'
import test from 'node:test'

import { parsePairingCode, validateRelayUrl } from '../src/renderer/helpers/deviceSync.js'

test('parses a complete Tubora pairing code', () => {
  const roomId = '123456789012345678901234'
  const secret = 'A'.repeat(43)

  assert.deepEqual(parsePairingCode(`tubora1.${roomId}.${secret}`), { roomId, secret })
})

test('rejects malformed and incomplete pairing codes', () => {
  assert.throws(() => parsePairingCode('not-a-pairing-code'), /valid Tubora pairing code/)
  assert.throws(() => parsePairingCode('tubora1.short.A'), /incomplete or invalid/)
})

test('requires secure WebSocket for remote pairing relays', () => {
  assert.equal(validateRelayUrl('wss://relay.example.net'), 'wss://relay.example.net/')
  assert.equal(validateRelayUrl('ws://localhost:8787'), 'ws://localhost:8787/')
  assert.equal(validateRelayUrl('ws://127.0.0.1:8787'), 'ws://127.0.0.1:8787/')
  assert.equal(validateRelayUrl('ws://[::1]:8787'), 'ws://[::1]:8787/')
  assert.throws(() => validateRelayUrl('ws://relay.example.net'), /Use wss/)
  assert.throws(() => validateRelayUrl('https://relay.example.net'), /must start with ws/)
})
