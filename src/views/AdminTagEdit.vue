<template>
  <main class="container admin-tag-edit">
    <h1>Edit BikeTag</h1>
    <p v-if="!store.isBikeTagAdmin" role="alert">BikeTag Admin access required.</p>
    <template v-else>
      <form @submit.prevent="load">
        <label for="tag-number">Tag number</label>
        <input
          id="tag-number"
          v-model.number="number"
          type="number"
          min="1"
          step="1"
          required
          :disabled="busy"
        />
        <button type="submit" :disabled="busy">Load tag</button>
      </form>
      <form v-if="loaded" @submit.prevent="save">
        <h2>Tag #{{ loaded.tag.tagnumber }}</h2>
        <fieldset :disabled="busy">
          <legend>Mystery</legend>
          <img v-if="loaded.tag.mysteryImageUrl" :src="loaded.tag.mysteryImageUrl" alt="Mystery" />
          <label for="mystery-player">Mystery player</label>
          <input id="mystery-player" v-model="fields.mysteryPlayer" />
          <p v-if="linkedPrevious">
            Also updates the found player for #{{ loaded.previous?.tagnumber }}.
          </p>
          <label for="mystery-time">Mystery time (Unix seconds)</label>
          <input
            id="mystery-time"
            v-model.number="fields.mysteryTime"
            type="number"
            min="0"
            step="1"
          />
          <label for="hint">Hint</label>
          <input id="hint" v-model="fields.hint" />
        </fieldset>
        <fieldset v-if="loaded.tag.foundImageUrl" :disabled="busy">
          <legend>Find</legend>
          <img :src="loaded.tag.foundImageUrl" alt="Found" />
          <label for="found-player">Found player</label>
          <input id="found-player" v-model="fields.foundPlayer" />
          <p v-if="linkedNext">
            Also updates the mystery player for #{{ loaded.next?.tagnumber }}.
          </p>
          <label for="found-time">Found time (Unix seconds)</label>
          <input id="found-time" v-model.number="fields.foundTime" type="number" min="0" step="1" />
          <label for="found-location">Location</label>
          <input id="found-location" v-model="fields.foundLocation" />
          <label for="latitude">Latitude</label>
          <input
            id="latitude"
            v-model.number="gps.lat"
            type="number"
            min="-90"
            max="90"
            step="any"
          />
          <label for="longitude">Longitude</label>
          <input
            id="longitude"
            v-model.number="gps.long"
            type="number"
            min="-180"
            max="180"
            step="any"
          />
          <label for="altitude">Altitude</label>
          <input id="altitude" v-model.number="gps.alt" type="number" step="any" />
        </fieldset>
        <button type="submit" :disabled="busy || !dirty">Save changes</button>
        <p>
          Player name corrections also update matching adjacent credits. Existing player IDs are
          preserved.
        </p>
      </form>
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-if="notice" role="status">{{ notice }}</p>
    </template>
    <router-link to="/dashboard">Back to dashboard</router-link>
  </main>
</template>

<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import type { Tag } from 'biketag'
import { getApiUrl } from '@/common'
import {
  adminEditableFields,
  normalizePlayerName,
  tagEditFingerprint,
  type AdminTagChanges,
} from '@/common/admin-tag-edits'
import { useBikeTagStore } from '@/store'

const store = useBikeTagStore()
const number = ref(1)
const busy = ref(false)
const error = ref('')
const notice = ref('')
const loaded = ref<{ tag: Tag; previous?: Tag; next?: Tag } | null>(null)
const fields = reactive({
  mysteryPlayer: '',
  mysteryTime: 0,
  hint: '',
  foundPlayer: '',
  foundTime: 0,
  foundLocation: '',
})
const gps = reactive({ lat: 0, long: 0, alt: 0 })
const baseline = ref<Record<string, unknown>>({})
const linkedPrevious = computed(
  () =>
    !!loaded.value?.tag.mysteryPlayer?.trim() &&
    loaded.value.previous?.foundPlayer != null &&
    normalizePlayerName(loaded.value.previous.foundPlayer) ===
      normalizePlayerName(loaded.value.tag.mysteryPlayer),
)
const linkedNext = computed(
  () =>
    !!loaded.value?.tag.foundPlayer?.trim() &&
    loaded.value.next?.mysteryPlayer != null &&
    normalizePlayerName(loaded.value.next.mysteryPlayer) ===
      normalizePlayerName(loaded.value.tag.foundPlayer),
)
const changes = computed<AdminTagChanges>(() => {
  if (!loaded.value) return {}
  const tag = loaded.value.tag
  const values = { ...fields, gps: { ...gps } }
  return Object.fromEntries(
    adminEditableFields
      .filter(
        (field) =>
          (field.startsWith('mystery') || field === 'hint' || !!tag.foundImageUrl) &&
          JSON.stringify(values[field]) !== JSON.stringify(baseline.value[field]),
      )
      .map((field) => [field, values[field]]),
  )
})
const dirty = computed(() => Object.keys(changes.value).length > 0)

async function request(body: object) {
  const response = await fetch(getApiUrl('admin-tag-edit'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', authorization: `Bearer ${store.auth0Token}` },
    body: JSON.stringify(body),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data.error || 'Request failed')
  return data
}
async function load() {
  if (busy.value || !store.isBikeTagAdmin) return
  busy.value = true
  error.value = ''
  notice.value = ''
  loaded.value = null
  try {
    const result = await request({ action: 'load', tagnumber: number.value })
    const tag = result.tag as Tag
    Object.assign(fields, {
      mysteryPlayer: tag.mysteryPlayer ?? '',
      mysteryTime: tag.mysteryTime ?? 0,
      hint: tag.hint ?? '',
      foundPlayer: tag.foundPlayer ?? '',
      foundTime: tag.foundTime ?? 0,
      foundLocation: tag.foundLocation ?? '',
    })
    Object.assign(gps, { lat: tag.gps?.lat ?? 0, long: tag.gps?.long ?? 0, alt: tag.gps?.alt ?? 0 })
    baseline.value = JSON.parse(JSON.stringify({ ...fields, gps: { ...gps } }))
    loaded.value = result
  } catch (cause) {
    error.value = (cause as Error).message
  } finally {
    busy.value = false
  }
}
async function save() {
  if (
    busy.value ||
    !loaded.value ||
    !dirty.value ||
    !window.confirm('Save these changes to the tag and any matching adjacent credits?')
  )
    return
  const { tag, previous, next } = loaded.value
  busy.value = true
  error.value = ''
  try {
    await request({
      action: 'save',
      tagnumber: tag.tagnumber,
      changes: changes.value,
      snapshot: {
        tag: tagEditFingerprint(tag),
        previous: tagEditFingerprint(previous),
        next: tagEditFingerprint(next),
      },
    })
    store.resetBikeTagCache()
    loaded.value = null
    notice.value = `Tag #${tag.tagnumber} saved. Load it again to verify.`
  } catch (cause) {
    error.value = (cause as Error).message
  } finally {
    busy.value = false
  }
}
</script>

<style scoped>
.admin-tag-edit {
  max-width: 650px;
  padding: 2rem 1rem;
}
form,
fieldset {
  margin-bottom: 1rem;
}
label,
input {
  display: block;
}
input {
  width: 100%;
  margin-bottom: 0.75rem;
}
img {
  max-width: 100%;
  max-height: 220px;
}
button {
  margin: 0.5rem 0;
}
</style>
