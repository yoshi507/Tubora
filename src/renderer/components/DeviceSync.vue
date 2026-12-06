<template>
  <FtSettingsSection :title="t('Settings.Device Sync')">
    <p class="deviceSyncDescription">
      {{ t('Settings.Device Sync Description') }}
    </p>
    <p class="deviceSyncHint">
      {{ t('Settings.Device Sync Direct Hint') }}
    </p>
    <label class="deviceSyncLabel" for="tubora-turn-url">
      {{ t('Settings.TURN Server URL') }}
    </label>
    <input
      id="tubora-turn-url"
      v-model="turnUrl"
      class="deviceSyncInput"
      type="text"
      :placeholder="t('Settings.TURN Server Placeholder')"
      autocomplete="off"
      spellcheck="false"
    >
    <label class="deviceSyncLabel" for="tubora-turn-username">
      {{ t('Settings.TURN Username') }}
    </label>
    <input
      id="tubora-turn-username"
      v-model="turnUsername"
      class="deviceSyncInput"
      type="text"
      autocomplete="off"
      spellcheck="false"
    >
    <label class="deviceSyncLabel" for="tubora-turn-credential">
      {{ t('Settings.TURN Credential') }}
    </label>
    <input
      id="tubora-turn-credential"
      v-model="turnCredential"
      class="deviceSyncInput"
      type="password"
      autocomplete="new-password"
    >
    <p class="deviceSyncHint">
      {{ t('Settings.TURN Server Hint') }}
    </p>
    <div class="deviceSyncActions">
      <FtButton
        :label="t('Settings.Create Pairing Offer')"
         :disabled="isBusy || hasPairing"
        @click="createPairing"
      />
      <FtButton
        :label="t('Settings.Pair with Code')"
        :disabled="isBusy || isPairing || isPaired"
        @click="joinPairing"
      />
      <FtButton
        v-if="isPairing && pairingRole === 'host'"
        :label="t('Settings.Accept Pairing Response')"
        :disabled="isBusy"
        @click="acceptPairing"
      />
      <FtButton
        v-if="isPaired"
        :label="t('Settings.Sync with Other Devices')"
        :disabled="isBusy"
        :icon="['fas', 'arrows-rotate']"
        @click="syncNow"
      />
      <FtButton
        v-if="hasPairing"
        :label="t('Settings.Disconnect Pairing')"
        @click="disconnect"
      />
      <FtButton
        v-if="reloadRequired"
        :label="t('Settings.Reload Tubora')"
        @click="reloadTubora"
      />
    </div>
    <template v-if="pairingCode">
      <label
        class="deviceSyncLabel"
        for="tubora-pairing-code"
      >
        {{ t('Settings.Your Pairing Code') }}
      </label>
      <textarea
        id="tubora-pairing-code"
        class="deviceSyncCode"
        :value="pairingCode"
        readonly
        rows="3"
        spellcheck="false"
        @focus="$event.target.select()"
      />
      <div class="deviceSyncActions">
        <FtButton
          :label="t('Settings.Share Pairing Code')"
          @click="sharePairingCode"
        />
      </div>
      <img
        v-if="pairingQrData"
        class="deviceSyncQr"
        :src="pairingQrData"
        :alt="t('Settings.Pairing QR Code Alt')"
      >
      <p class="deviceSyncHint">
        {{ t('Settings.Pairing Code Privacy Hint') }}
      </p>
    </template>
    <div
      v-if="canScanQr && !isPaired"
      class="deviceSyncActions"
    >
      <FtButton
        :label="isScanningQr ? t('Settings.Stop QR Scan') : t('Settings.Scan Pairing QR')"
        @click="scanPairingQr"
      />
    </div>
    <video
      v-if="canScanQr && !isPaired"
      ref="qrVideo"
      class="deviceSyncScanner"
      :class="{ deviceSyncScannerActive: isScanningQr }"
      playsinline
      muted
    />
    <label
      class="deviceSyncLabel"
      for="tubora-join-code"
    >
      {{ t('Settings.Peer Pairing Code') }}
    </label>
    <textarea
      id="tubora-join-code"
      v-model="pairingCodeInput"
      class="deviceSyncCode"
      rows="3"
      spellcheck="false"
      autocomplete="off"
    />
    <p
      class="deviceSyncStatus"
      role="status"
      aria-live="polite"
    >
      {{ status }}
    </p>
    <p class="deviceSyncHint">
      {{ t('Settings.Device Sync Auto Sync Hint') }}
    </p>
    <p class="deviceSyncHint">
      {{ t('Settings.Device Sync Transfer Details') }}
    </p>
    <p class="deviceSyncHint">
      {{ t('Settings.Device Sync Network Privacy') }}
    </p>
  </FtSettingsSection>
</template>

<script setup>
import { onBeforeUnmount, ref, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import qrcode from '../helpers/qrcode-generator.mjs'

import FtButton from './FtButton/FtButton.vue'
import FtSettingsSection from './FtSettingsSection/FtSettingsSection.vue'

import {
  DBHistoryHandlers,
  DBPlaylistHandlers,
  DBProfileHandlers,
  DBSearchHistoryHandlers,
  DBSettingHandlers
} from '../../datastores/handlers/index'
import { NON_TRANSFERABLE_SETTINGS } from '../store/modules/settings'
import {
  mergePlaylistRecord,
  mergeProfileRecord,
  startDeviceTransfer
} from '../helpers/deviceSync'

import './DeviceSync.css'

const { t } = useI18n()

const pairingRole = ref('')
const turnUrl = ref('')
const turnUsername = ref('')
const turnCredential = ref('')
const pairingCode = ref('')
const pairingQrData = ref('')
const qrVideo = useTemplateRef('qrVideo')
const isScanningQr = ref(false)
const canScanQr = typeof window !== 'undefined' &&
  'BarcodeDetector' in window && Boolean(navigator.mediaDevices?.getUserMedia)
const pairingCodeInput = ref('')
const status = ref('')
const isBusy = ref(false)
const isPaired = ref(false)
const isPairing = ref(false)
const hasPairing = ref(false)
const reloadRequired = ref(false)

watch(pairingCode, (value) => {
  if (!value) {
    pairingQrData.value = ''
    return
  }

  try {
    const qr = qrcode(0, 'M')
    qr.addData(value)
    qr.make()
    pairingQrData.value = 'data:image/svg+xml;charset=utf-8,' +
      encodeURIComponent(qr.createSvgTag(5, 4, 'Tubora pairing code'))
  } catch {
    pairingQrData.value = ''
    status.value = t('Settings.Pairing QR Too Large')
  }
})

const syncRuntime = window.__tuboraDeviceSync || (window.__tuboraDeviceSync = {
  activeTransfer: null,
  interval: null,
  statusHandler: null,
  syncInProgress: false,
  isPairing: false,
  isPaired: false,
  pairingRole: '',
  pairingCode: ''
})
let activeTransfer = syncRuntime.activeTransfer
let localSnapshotVersion = null
isPaired.value = Boolean(syncRuntime.isPaired)
isPairing.value = Boolean(syncRuntime.isPairing)
hasPairing.value = Boolean(activeTransfer)
pairingRole.value = syncRuntime.pairingRole || ''
pairingCode.value = syncRuntime.pairingCode || ''
syncRuntime.statusHandler = message => {
  status.value = message
  if (message.includes('Direct device connection established securely.')) {
    syncRuntime.isPaired = true
    syncRuntime.isPairing = false
    isPaired.value = true
    isPairing.value = false
    pairingCode.value = ''
    syncRuntime.pairingCode = ''
    startAutoSync()
  } else if (message.includes('A direct connection could not be established') ||
      message.includes('The device data channel closed')) {
    syncRuntime.isPaired = false
    isPaired.value = false
    stopAutoSync()
  }
}

function stopAutoSync() {
  if (syncRuntime.interval !== null) {
    clearInterval(syncRuntime.interval)
    syncRuntime.interval = null
  }
  document.removeEventListener('visibilitychange', syncWhenVisible)
  window.removeEventListener('online', syncWhenOnline)
}

function syncWhenVisible() {
  if (!document.hidden) syncRuntime.activeTransfer?.syncNow().catch(error => syncRuntime.statusHandler?.(error.message))
}

function syncWhenOnline() {
  syncRuntime.activeTransfer?.syncNow().catch(error => syncRuntime.statusHandler?.(error.message))
}

function startAutoSync() {
  if (syncRuntime.interval !== null) clearInterval(syncRuntime.interval)
  syncRuntime.interval = setInterval(() => {
    if (!document.hidden) syncWhenVisible()
  }, 5 * 60 * 1000)
  document.removeEventListener('visibilitychange', syncWhenVisible)
  window.removeEventListener('online', syncWhenOnline)
  document.addEventListener('visibilitychange', syncWhenVisible)
  window.addEventListener('online', syncWhenOnline)
}

function getDeviceId() {
  const existingId = localStorage.getItem('tubora-device-id')
  if (existingId) return existingId

  const bytes = crypto.getRandomValues(new Uint8Array(16))
  const deviceId = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  localStorage.setItem('tubora-device-id', deviceId)
  return deviceId
}

localSnapshotVersion = {
  createdAt: new Date().toISOString(),
  deviceId: getDeviceId()
}

async function getSnapshot() {
  localSnapshotVersion = {
    createdAt: new Date().toISOString(),
    deviceId: getDeviceId()
  }

  const [settings, profiles, playlists, history, searchHistory] = await Promise.all([
    DBSettingHandlers.find(),
    DBProfileHandlers.find(),
    DBPlaylistHandlers.find(),
    DBHistoryHandlers.find(),
    DBSearchHistoryHandlers.find()
  ])

  const tombstones = updateDeletionTombstones({ profiles, playlists, history, searchHistory })

  return {
    format: 'tubora-device-library',
    version: 1,
    ...localSnapshotVersion,
    tombstones,
    settings: settings.filter((setting) => {
      return isPlainRecord(setting) &&
        typeof setting._id === 'string' &&
        !NON_TRANSFERABLE_SETTINGS.has(setting._id) &&
        !['settingsPassword', 'bounds'].includes(setting._id)
    }),
    profiles,
    playlists,
    history,
    searchHistory
  }
}

function readSyncStorage(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || 'null')
    return value ?? fallback
  } catch {
    return fallback
  }
}

function updateDeletionTombstones(collections) {
  const baselineKey = 'tubora-device-sync-baseline-v1'
  const tombstoneKey = 'tubora-device-sync-tombstones-v1'
  const previous = readSyncStorage(baselineKey, null)
  const tombstones = readSyncStorage(tombstoneKey, [])
  const next = {
    profiles: collections.profiles.map(item => item._id).filter(Boolean),
    profileSubscriptions: collections.profiles.flatMap(profile =>
      (profile.subscriptions || []).map(channel => ({ parentId: profile._id, id: channel.id }))
    ),
    playlists: collections.playlists.map(item => item._id).filter(Boolean),
    history: collections.history.map(item => item.videoId).filter(Boolean),
    searchHistory: collections.searchHistory.map(item => item._id).filter(Boolean),
    playlistVideos: collections.playlists.flatMap(playlist =>
      (playlist.videos || []).map(video => ({
        parentId: playlist._id,
        itemId: video.playlistItemId || video.videoId,
        videoId: video.videoId,
        playlistItemId: video.playlistItemId
      }))
    )
  }
  const known = new Set(tombstones.map(item => item.key))
  const add = (collection, id, extra = {}) => {
    const key = collection + ':' + (extra.parentId ? extra.parentId + ':' : '') + id
    if (!known.has(key)) {
      tombstones.push({ key, collection, id, deletedAt: Date.now(), ...extra })
      known.add(key)
    }
  }

  if (previous) {
    for (const collection of ['profiles', 'playlists', 'history', 'searchHistory']) {
      const current = new Set(next[collection])
      for (const id of previous[collection] || []) {
        if (!current.has(id)) add(collection, id)
      }
    }
    const currentSubscriptions = new Set(next.profileSubscriptions.map(item => item.parentId + ':' + item.id))
    for (const item of previous.profileSubscriptions || []) {
      if (!currentSubscriptions.has(item.parentId + ':' + item.id)) {
        add('profileSubscriptions', item.id, { parentId: item.parentId })
      }
    }
    const currentVideos = new Set(next.playlistVideos.map(item => item.parentId + ':' + item.itemId))
    for (const item of previous.playlistVideos || []) {
      if (!currentVideos.has(item.parentId + ':' + item.itemId)) {
        add('playlistVideos', item.itemId, {
          parentId: item.parentId,
          videoId: item.videoId,
          playlistItemId: item.playlistItemId
        })
      }
    }
  }

  // Keep the journal bounded while retaining enough history for offline devices.
  const bounded = tombstones.slice(-50_000)
  localStorage.setItem(tombstoneKey, JSON.stringify(bounded))
  localStorage.setItem(baselineKey, JSON.stringify(next))
  return bounded
}

async function applyDeletionTombstones(incomingTombstones) {
  if (!Array.isArray(incomingTombstones)) return
  const key = 'tubora-device-sync-tombstones-v1'
  const local = readSyncStorage(key, [])
  const merged = new Map(local.map(item => [item.key, item]))
  for (const item of incomingTombstones) {
    if (isPlainRecord(item) && typeof item.key === 'string' &&
        typeof item.collection === 'string' && Number.isFinite(item.deletedAt)) {
      const existing = merged.get(item.key)
      if (!existing || item.deletedAt > existing.deletedAt) merged.set(item.key, item)
    }
  }
  const tombstones = [...merged.values()].slice(-50_000)
  localStorage.setItem(key, JSON.stringify(tombstones))

  for (const item of incomingTombstones) {
    if (!isPlainRecord(item)) continue
    if (item.collection === 'profiles' && typeof item.id === 'string') {
      await DBProfileHandlers.delete(item.id)
    } else if (item.collection === 'profileSubscriptions' &&
        typeof item.id === 'string' && typeof item.parentId === 'string') {
      await DBProfileHandlers.removeChannelFromProfiles(item.id, [item.parentId])
    } else if (item.collection === 'playlists' && typeof item.id === 'string') {
      await DBPlaylistHandlers.delete(item.id)
    } else if (item.collection === 'history' && typeof item.id === 'string') {
      await DBHistoryHandlers.delete(item.id)
    } else if (item.collection === 'searchHistory' && typeof item.id === 'string') {
      await DBSearchHistoryHandlers.delete(item.id)
    } else if (item.collection === 'playlistVideos' &&
        typeof item.parentId === 'string' &&
        (typeof item.videoId === 'string' || typeof item.playlistItemId === 'string')) {
      await DBPlaylistHandlers.deleteVideoIdByPlaylistId(
        item.parentId,
        item.deletedAt,
        item.videoId,
        item.playlistItemId
      )
    }
  }
}

function isTombstoned(collection, id, tombstones, parentId) {
  return tombstones.some(item => item.collection === collection &&
    item.id === id && (!parentId || item.parentId === parentId))
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function applySnapshot(snapshot) {
  if (!isPlainRecord(snapshot) ||
      snapshot.format !== 'tubora-device-library' ||
      snapshot.version !== 1) {
    throw new Error('The paired device sent an unsupported library format.')
  }

  if (typeof snapshot.deviceId !== 'string' || !Number.isFinite(Date.parse(snapshot.createdAt))) {
    throw new Error('The paired device sent invalid sync metadata.')
  }

  const collections = ['settings', 'profiles', 'playlists', 'history', 'searchHistory']
  for (const collection of collections) {
    if (!Array.isArray(snapshot[collection]) || snapshot[collection].length > 100_000) {
      throw new Error('The paired device sent invalid ' + collection + ' data.')
    }
  }

  await applyDeletionTombstones(snapshot.tombstones || [])
  const tombstones = readSyncStorage('tubora-device-sync-tombstones-v1', [])
  const incomingTime = Date.parse(snapshot.createdAt)
  const localTime = Date.parse(localSnapshotVersion?.createdAt || '')
  const incomingWins = incomingTime > localTime ||
    (incomingTime === localTime && snapshot.deviceId > (localSnapshotVersion?.deviceId || ''))

  const [localSettings, localProfiles, localPlaylists, localHistory, localSearchHistory] = await Promise.all([
    DBSettingHandlers.find(),
    DBProfileHandlers.find(),
    DBPlaylistHandlers.find(),
    DBHistoryHandlers.find(),
    DBSearchHistoryHandlers.find()
  ])

  const existingSettings = new Set(localSettings.map(({ _id }) => _id))
  const existingHistory = new Set(localHistory.map(({ videoId }) => videoId))
  const existingSearchHistory = new Set(localSearchHistory.map(({ _id }) => _id))

  for (const setting of snapshot.settings) {
    if (isPlainRecord(setting) &&
        typeof setting._id === 'string' &&
        !NON_TRANSFERABLE_SETTINGS.has(setting._id) &&
        !['settingsPassword', 'bounds'].includes(setting._id) &&
        (incomingWins || !existingSettings.has(setting._id))) {
      await DBSettingHandlers.upsert(setting._id, setting.value)
    }
  }

  for (const profile of snapshot.profiles) {
    if (!isPlainRecord(profile) || typeof profile._id !== 'string' || isTombstoned('profiles', profile._id, tombstones)) continue
    profile.subscriptions = (profile.subscriptions || []).filter(channel =>
      !isTombstoned('profileSubscriptions', channel.id, tombstones, profile._id))

    const localProfile = localProfiles.find(({ _id }) => _id === profile._id)
    if (!localProfile) {
      await DBProfileHandlers.upsert(profile)
      continue
    }

    await DBProfileHandlers.upsert(mergeProfileRecord(localProfile, profile, incomingWins))
  }

  for (const playlist of snapshot.playlists) {
    if (!isPlainRecord(playlist) || typeof playlist._id !== 'string' || isTombstoned('playlists', playlist._id, tombstones)) continue
    playlist.videos = (playlist.videos || []).filter(video => !isTombstoned('playlistVideos', video.playlistItemId || video.videoId, tombstones, playlist._id))

    const localPlaylist = localPlaylists.find(({ _id }) => _id === playlist._id)
    if (!localPlaylist) {
      await DBPlaylistHandlers.upsert(playlist)
      continue
    }

    await DBPlaylistHandlers.upsert(mergePlaylistRecord(localPlaylist, playlist, incomingWins))
  }

  for (const video of snapshot.history) {
    if (isPlainRecord(video) && !isTombstoned('history', video.videoId, tombstones) &&
        typeof video.videoId === 'string' &&
        (incomingWins || !existingHistory.has(video.videoId))) {
      await DBHistoryHandlers.upsert(video)
    }
  }

  for (const entry of snapshot.searchHistory) {
    if (isPlainRecord(entry) && !isTombstoned('searchHistory', entry._id, tombstones) &&
        typeof entry._id === 'string' &&
        (incomingWins || !existingSearchHistory.has(entry._id))) {
      await DBSearchHistoryHandlers.upsert(entry)
    }
  }

  reloadRequired.value = true
}

async function startTransfer(role) {
  if (isBusy.value || isPaired.value || isPairing.value) return
  isBusy.value = true
  status.value = role === 'host'
    ? t('Settings.Creating Direct Offer')
    : t('Settings.Creating Direct Answer')

  try {
    syncRuntime.statusHandler = message => {
      status.value = message
      if (message.includes('Direct device connection established securely.')) {
        syncRuntime.isPaired = true
        syncRuntime.isPairing = false
        isPaired.value = true
        isPairing.value = false
        pairingCode.value = ''
        startAutoSync()
      }
    }
    activeTransfer = await startDeviceTransfer({
      role,
      turnUrl: turnUrl.value.trim(),
      turnUsername: turnUsername.value.trim(),
      turnCredential: turnCredential.value,
      pairingCode: role === 'guest' ? pairingCodeInput.value : undefined,
      getSnapshot,
      applySnapshot,
      onStatus: message => syncRuntime.statusHandler?.(message)
    })

    syncRuntime.activeTransfer = activeTransfer
    hasPairing.value = true
    syncRuntime.isPairing = true
    syncRuntime.isPaired = false
    syncRuntime.pairingRole = role
    isPairing.value = true
    pairingRole.value = role
    pairingCode.value = activeTransfer.pairingCode || ''
    syncRuntime.pairingCode = pairingCode.value
    pairingCodeInput.value = ''
    status.value = role === 'host'
      ? t('Settings.Share Offer QR')
      : t('Settings.Share Answer QR')
  } catch (error) {
    status.value = error instanceof Error ? error.message : String(error)
    activeTransfer?.disconnect()
    activeTransfer = null
    hasPairing.value = false
    syncRuntime.activeTransfer = null
    syncRuntime.isPairing = false
    syncRuntime.pairingRole = ''
    syncRuntime.pairingCode = ''
    isPairing.value = false
  } finally {
    isBusy.value = false
  }
}

let qrStream = null
let qrFrame = null

function stopQrScan() {
  isScanningQr.value = false
  qrStream?.getTracks().forEach(track => track.stop())
  qrStream = null
  if (qrFrame !== null) {
    cancelAnimationFrame(qrFrame)
    qrFrame = null
  }
  if (qrVideo.value) qrVideo.value.srcObject = null
}

async function scanPairingQr() {
  if (isScanningQr.value) {
    stopQrScan()
    return
  }

  try {
    qrStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false
    })
    qrVideo.value.srcObject = qrStream
    await qrVideo.value.play()
    const detector = new window.BarcodeDetector({ formats: ['qr_code'] })
    isScanningQr.value = true
    status.value = t('Settings.Scanning Pairing QR')

    const scanFrame = async () => {
      if (!isScanningQr.value) return
      try {
        const codes = await detector.detect(qrVideo.value)
        const pairing = codes.find(code => {
          return typeof code.rawValue === 'string' && code.rawValue.startsWith('tubora2.')
        })
        if (pairing) {
          stopQrScan()
          if (isPairing.value && pairingRole.value === 'host') {
            pairingCodeInput.value = pairing.rawValue
            await acceptPairing()
          } else {
            pairingCodeInput.value = pairing.rawValue
            status.value = t('Settings.Pairing QR Scanned')
          }
          return
        }
      } catch (error) {
        status.value = error instanceof Error ? error.message : String(error)
        stopQrScan()
        return
      }
      qrFrame = requestAnimationFrame(scanFrame)
    }

    scanFrame()
  } catch (error) {
    status.value = error instanceof Error ? error.message : String(error)
    stopQrScan()
  }
}

async function sharePairingCode() {
  if (!pairingCode.value) return

  try {
    if (navigator.share) {
      await navigator.share({
        title: 'Tubora device pairing',
        text: pairingCode.value
      })
    } else if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(pairingCode.value)
      status.value = t('Settings.Pairing Code Copied')
    } else {
      status.value = t('Settings.Pairing Code Share Unavailable')
    }
  } catch (error) {
    if (error?.name !== 'AbortError') {
      status.value = error instanceof Error ? error.message : String(error)
    }
  }
}

function createPairing() {
  startTransfer('host')
}

function joinPairing() {
  startTransfer('guest')
}

async function syncNow() {
  if (!activeTransfer || isBusy.value) return

  isBusy.value = true
  try {
    await activeTransfer.syncNow()
  } catch (error) {
    status.value = error instanceof Error ? error.message : String(error)
  } finally {
    isBusy.value = false
  }
}

async function acceptPairing() {
  if (!activeTransfer || pairingRole.value !== 'host' || isBusy.value) return
  isBusy.value = true
  try {
    await activeTransfer.acceptPairingCode(pairingCodeInput.value)
    pairingCodeInput.value = ''
    pairingCode.value = ''
    syncRuntime.pairingCode = ''
    status.value = t('Settings.DirectConnectionStarting')
  } catch (error) {
    status.value = error instanceof Error ? error.message : String(error)
  } finally {
    isBusy.value = false
  }
}

function disconnect() {
  stopAutoSync()
  activeTransfer?.disconnect()
  activeTransfer = null
  syncRuntime.activeTransfer = null
  hasPairing.value = false
  syncRuntime.isPaired = false
  syncRuntime.isPairing = false
  syncRuntime.pairingRole = ''
  syncRuntime.pairingCode = ''
  isPaired.value = false
  isPairing.value = false
  pairingRole.value = ''
  pairingCode.value = ''
  pairingCodeInput.value = ''
}

function reloadTubora() {
  window.location.reload()
}

onBeforeUnmount(() => {
  // The WebRTC peer and timer intentionally outlive this settings panel.
  // They are closed only by the explicit Disconnect action or window shutdown.
  stopQrScan()
})

window.addEventListener('beforeunload', () => {
  stopAutoSync()
  syncRuntime.activeTransfer?.disconnect()
  syncRuntime.activeTransfer = null
}, { once: true })
</script>
