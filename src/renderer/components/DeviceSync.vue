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
      <p class="deviceSyncHint">
        {{ t('Settings.Pairing Code Privacy Hint') }}
      </p>
    </template>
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
      {{ t('Settings.Device Sync Transfer Details') }}
    </p>
    <p class="deviceSyncHint">
      {{ t('Settings.Device Sync Network Privacy') }}
    </p>
  </FtSettingsSection>
</template>

<script setup>
import { onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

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
import { startDeviceTransfer } from '../helpers/deviceSync'

import './DeviceSync.css'

const { t } = useI18n()

const relayUrl = ref(localStorage.getItem('tubora-device-sync-relay') || '')
const pairingCode = ref('')
const pairingCodeInput = ref('')
const status = ref('')
const isBusy = ref(false)
const isPaired = ref(false)
const reloadRequired = ref(false)

watch(relayUrl, (value) => {
  localStorage.setItem('tubora-device-sync-relay', value)
})

let activeTransfer = null
let localSnapshotVersion = null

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
  const existingPlaylists = new Set(localPlaylists.map(({ _id }) => _id))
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

    // Subscriptions are additive during sync so both devices keep channels
    // added on either side, even when one snapshot is older.
    const preferredProfile = incomingWins ? profile : localProfile
    const fallbackProfile = incomingWins ? localProfile : profile
    const mergedSubscriptions = new Map()

    for (const channel of Array.isArray(fallbackProfile.subscriptions)
      ? fallbackProfile.subscriptions
      : []) {
      if (isPlainRecord(channel) && typeof channel.id === 'string') {
        mergedSubscriptions.set(channel.id, channel)
      }
    }

    for (const channel of Array.isArray(preferredProfile.subscriptions)
      ? preferredProfile.subscriptions
      : []) {
      if (isPlainRecord(channel) && typeof channel.id === 'string') {
        mergedSubscriptions.set(channel.id, channel)
      }
    }

    await DBProfileHandlers.upsert({
      ...fallbackProfile,
      ...preferredProfile,
      subscriptions: [...mergedSubscriptions.values()]
    })
  }

  for (const playlist of snapshot.playlists) {
    if (!isPlainRecord(playlist) || typeof playlist._id !== 'string') continue

    const localPlaylist = localPlaylists.find(({ _id }) => _id === playlist._id)
    if (!localPlaylist) {
      await DBPlaylistHandlers.upsert(playlist)
      continue
    }

    // Keep additions from both devices in shared playlists (including
    // Favorites and Watch Later), while retaining the preferred ordering.
    const preferredPlaylist = incomingWins ? playlist : localPlaylist
    const fallbackPlaylist = incomingWins ? localPlaylist : playlist
    const preferredVideos = Array.isArray(preferredPlaylist.videos)
      ? preferredPlaylist.videos
      : []
    const fallbackVideos = Array.isArray(fallbackPlaylist.videos)
      ? fallbackPlaylist.videos
      : []
    const mergedVideos = [...preferredVideos]
    const videoIds = new Set(preferredVideos
      .filter(video => isPlainRecord(video) && typeof video.videoId === 'string')
      .map(video => video.videoId))

    for (const video of fallbackVideos) {
      if (!isPlainRecord(video) || typeof video.videoId !== 'string') continue
      if (!videoIds.has(video.videoId)) {
        mergedVideos.push(video)
        videoIds.add(video.videoId)
      }
    }

    await DBPlaylistHandlers.upsert({
      ...fallbackPlaylist,
      ...preferredPlaylist,
      videos: mergedVideos
    })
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
      pairingCode: role === 'guest' ? pairingCodeInput.value : undefined,
      getSnapshot,
      applySnapshot,
      onStatus: (message) => {
        status.value = message
      }
    })

    pairingCode.value = activeTransfer.pairingCode || ''
    isPaired.value = true
  } catch (error) {
    status.value = error instanceof Error ? error.message : String(error)
    activeTransfer?.disconnect()
    activeTransfer = null
  } finally {
    isBusy.value = false
  }
}

function createPairing() {
  startTransfer('host')
}

function joinPairing() {
  startTransfer('guest')
}

async function syncNow() {
  if (!activeTransfer) return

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
  activeTransfer?.disconnect()
  activeTransfer = null
  isPaired.value = false
  pairingCode.value = ''
}

function reloadTubora() {
  window.location.reload()
}

onBeforeUnmount(() => {
  activeTransfer?.disconnect()
})
</script>
