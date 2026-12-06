<template>
  <FtSettingsSection :title="t('Settings.Device Sync')">
    <p class="deviceSyncDescription">
      {{ t('Settings.Device Sync Description') }}
    </p>
    <label
      class="deviceSyncLabel"
      for="tubora-relay-url"
    >
      {{ t('Settings.WebSocket Relay URL') }}
    </label>
    <input
      id="tubora-relay-url"
      v-model="relayUrl"
      class="deviceSyncInput"
      type="url"
      :placeholder="t('Settings.Relay URL Placeholder')"
      autocomplete="url"
      spellcheck="false"
    >
    <p class="deviceSyncHint">
      {{ t('Settings.Device Sync Relay Hint') }}
      <a
        href="https://github.com/yoshi507/Tubora/tree/development/sync-relay"
        target="_blank"
        rel="noreferrer"
      >{{ t('Settings.Relay Setup Guide') }}</a>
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
        :label="t('Settings.Create Pairing Code')"
        :disabled="isBusy || isPaired"
        @click="createPairing"
      />
      <FtButton
        :label="t('Settings.Pair with Code')"
        :disabled="isBusy || isPaired"
        @click="joinPairing"
      />
      <FtButton
        v-if="isPaired"
        :label="t('Settings.Sync Now')"
        :disabled="isBusy"
        @click="syncNow"
      />
      <FtButton
        v-if="isPaired"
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
        class="deviceSyncQr"
        :src="pairingQrData"
        :alt="t('Settings.Pairing QR Code Alt')"
      >
      <p class="deviceSyncHint">
        {{ t('Settings.Pairing Code Privacy Hint') }}
      </p>
    </template>
    <div
      v-if="canScanQr"
      class="deviceSyncActions"
    >
      <FtButton
        :label="isScanningQr ? t('Settings.Stop QR Scan') : t('Settings.Scan Pairing QR')"
        @click="scanPairingQr"
      />
    </div>
    <video
      v-if="canScanQr"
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

const relayUrl = ref(localStorage.getItem('tubora-device-sync-relay') || '')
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
const reloadRequired = ref(false)

watch(relayUrl, (value) => {
  localStorage.setItem('tubora-device-sync-relay', value)
})

watch(pairingCode, (value) => {
  if (!value) {
    pairingQrData.value = ''
    return
  }

  const qr = qrcode(0, 'M')
  qr.addData(value)
  qr.make()
  pairingQrData.value = 'data:image/svg+xml;charset=utf-8,' +
    encodeURIComponent(qr.createSvgTag(5, 4, 'Tubora pairing code'))
})

let activeTransfer = null
let localSnapshotVersion = null
let autoSyncInterval = null

function stopAutoSync() {
  if (autoSyncInterval !== null) {
    clearInterval(autoSyncInterval)
    autoSyncInterval = null
  }
  document.removeEventListener('visibilitychange', syncWhenVisible)
  window.removeEventListener('online', syncWhenOnline)
}

function syncWhenVisible() {
  if (!document.hidden) syncNow()
}

function syncWhenOnline() {
  syncNow()
}

function startAutoSync() {
  stopAutoSync()
  autoSyncInterval = setInterval(() => {
    if (!document.hidden) syncNow()
  }, 5 * 60 * 1000)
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

  return {
    format: 'tubora-device-library',
    version: 1,
    ...localSnapshotVersion,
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
    if (!isPlainRecord(profile) || typeof profile._id !== 'string') continue

    const localProfile = localProfiles.find(({ _id }) => _id === profile._id)
    if (!localProfile) {
      await DBProfileHandlers.upsert(profile)
      continue
    }

    await DBProfileHandlers.upsert(mergeProfileRecord(localProfile, profile, incomingWins))
  }

  for (const playlist of snapshot.playlists) {
    if (!isPlainRecord(playlist) || typeof playlist._id !== 'string') continue

    const localPlaylist = localPlaylists.find(({ _id }) => _id === playlist._id)
    if (!localPlaylist) {
      await DBPlaylistHandlers.upsert(playlist)
      continue
    }

    await DBPlaylistHandlers.upsert(mergePlaylistRecord(localPlaylist, playlist, incomingWins))
  }

  for (const video of snapshot.history) {
    if (isPlainRecord(video) &&
        typeof video.videoId === 'string' &&
        (incomingWins || !existingHistory.has(video.videoId))) {
      await DBHistoryHandlers.upsert(video)
    }
  }

  for (const entry of snapshot.searchHistory) {
    if (isPlainRecord(entry) &&
        typeof entry._id === 'string' &&
        (incomingWins || !existingSearchHistory.has(entry._id))) {
      await DBSearchHistoryHandlers.upsert(entry)
    }
  }

  reloadRequired.value = true
}

async function startTransfer(role) {
  if (isBusy.value || isPaired.value) return
  if (!relayUrl.value.trim()) {
    status.value = t('Settings.Enter Relay URL First')
    return
  }

  isBusy.value = true
  status.value = t('Settings.Connecting to Pairing Relay')

  try {
    activeTransfer = await startDeviceTransfer({
      role,
      relayUrl: relayUrl.value.trim(),
      turnUrl: turnUrl.value.trim(),
      turnUsername: turnUsername.value.trim(),
      turnCredential: turnCredential.value,
      pairingCode: role === 'guest' ? pairingCodeInput.value : undefined,
      getSnapshot,
      applySnapshot,
      onStatus: (message) => {
        status.value = message
      }
    })

    pairingCode.value = activeTransfer.pairingCode || ''
    isPaired.value = true
    startAutoSync()
  } catch (error) {
    status.value = error instanceof Error ? error.message : String(error)
    activeTransfer?.disconnect()
    activeTransfer = null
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
          return typeof code.rawValue === 'string' && code.rawValue.startsWith('tubora1.')
        })
        if (pairing) {
          pairingCodeInput.value = pairing.rawValue
          status.value = t('Settings.Pairing QR Scanned')
          stopQrScan()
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

function disconnect() {
  stopAutoSync()
  activeTransfer?.disconnect()
  activeTransfer = null
  isPaired.value = false
  pairingCode.value = ''
}

function reloadTubora() {
  window.location.reload()
}

onBeforeUnmount(() => {
  stopQrScan()
  stopAutoSync()
  activeTransfer?.disconnect()
})
</script>
