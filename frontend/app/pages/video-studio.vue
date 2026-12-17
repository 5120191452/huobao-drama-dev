<template>
  <div class="vstudio">
    <header class="vstudio-head">
      <div class="head-copy">
        <h1>{{ t('videoStudio.title') }}</h1>
        <p>{{ t('videoStudio.subtitle') }}</p>
      </div>
      <div class="model-bar">
        <div class="model-field">
          <label>{{ t('videoStudio.configLabel') }}</label>
          <select v-model.number="selectedConfigId" class="field-select" :disabled="!activeConfigs.length">
            <option v-for="c in activeConfigs" :key="c.id" :value="c.id">{{ c.name }}</option>
          </select>
        </div>
        <div class="model-field">
          <label>{{ t('videoStudio.modelLabel') }}</label>
          <select v-model="selectedModel" class="field-select" :disabled="!modelOptions.length">
            <option v-for="m in modelOptions" :key="m" :value="m">{{ m }}</option>
          </select>
        </div>
        <div v-if="currentConfig" class="provider-tag">{{ currentConfig.provider }}</div>
      </div>
    </header>

    <div v-if="loadingConfigs" class="vstudio-state card">
      <Loader2 :size="22" class="animate-spin" />
      <span>{{ t('videoStudio.loadingModels') }}</span>
    </div>

    <div v-else-if="!activeConfigs.length" class="vstudio-state card">
      <Film :size="30" :stroke-width="1.3" />
      <div class="state-title">{{ t('videoStudio.noModelTitle') }}</div>
      <div class="state-desc">{{ t('videoStudio.noModelDesc') }}</div>
      <NuxtLink to="/settings" class="btn btn-primary btn-sm">{{ t('videoStudio.goSettings') }}</NuxtLink>
    </div>

    <div v-else class="vstudio-body">
      <section class="card panel form-panel">
        <div class="panel-block">
          <div class="block-title">{{ t('videoStudio.promptLabel') }}</div>
          <textarea
            v-model="prompt"
            class="field-textarea"
            rows="5"
            :placeholder="t('videoStudio.promptPlaceholder')"
          />
        </div>

        <div class="panel-block">
          <div class="block-title">
            {{ t('videoStudio.refsTitle') }}
            <span class="block-hint">{{ t('videoStudio.refsHint') }}</span>
          </div>
          <div v-for="g in refGroups" :key="g.kind" class="ref-group">
            <div class="ref-head">
              <span class="ref-title">{{ g.label }}</span>
              <span class="ref-count">{{ g.items.length }}/{{ limits[g.kind] }}</span>
              <button
                class="btn btn-sm btn-ghost"
                :disabled="uploading[g.kind] || g.items.length >= limits[g.kind]"
                @click="pick(g.kind)"
              >
                <Loader2 v-if="uploading[g.kind]" :size="12" class="animate-spin" />
                <Plus v-else :size="12" />
                {{ t('videoStudio.add') }}
              </button>
            </div>
            <div v-if="g.items.length" class="ref-items">
              <div v-for="(it, idx) in g.items" :key="it.url + idx" class="ref-item">
                <img v-if="g.kind === 'image'" :src="withSlash(it.url)" :alt="it.name" />
                <div v-else class="ref-file" :title="it.name">
                  <Film v-if="g.kind === 'video'" :size="13" />
                  <Music v-else :size="13" />
                  <span>{{ it.name }}</span>
                </div>
                <button class="ref-del" :title="t('videoStudio.remove')" @click="g.items.splice(idx, 1)">
                  <X :size="11" />
                </button>
              </div>
            </div>
            <div v-else class="ref-empty">{{ t('videoStudio.refEmpty', { type: g.label }) }}</div>
            <input
              :ref="el => setFileInput(g.kind, el)"
              type="file"
              :accept="g.accept"
              multiple
              hidden
              @change="e => onFiles(g.kind, e)"
            />
          </div>
        </div>

        <div class="panel-block options-block">
          <label class="option-field">
            <span>{{ t('videoStudio.durationLabel') }}</span>
            <select v-model.number="duration" class="field-select">
              <option v-for="d in DURATIONS" :key="d" :value="d">{{ d }}{{ t('videoStudio.seconds') }}</option>
            </select>
          </label>
          <label class="option-field">
            <span>{{ t('videoStudio.aspectLabel') }}</span>
            <select v-model="aspectRatio" class="field-select">
              <option v-for="r in ASPECTS" :key="r" :value="r">{{ r }}</option>
            </select>
          </label>
          <label class="option-field switch-field">
            <span>{{ t('videoStudio.audioLabel') }}</span>
            <button
              type="button"
              class="switch"
              :class="{ on: generateAudio }"
              role="switch"
              :aria-checked="generateAudio"
              @click="generateAudio = !generateAudio"
            >
              <span class="switch-dot" />
            </button>
          </label>
        </div>

        <button class="btn btn-primary btn-lg generate-btn" :disabled="submitting" @click="generate">
          <Loader2 v-if="submitting" :size="15" class="animate-spin" />
          <Sparkles v-else :size="15" />
          {{ submitting ? t('videoStudio.submitting') : t('videoStudio.generate') }}
        </button>
        <p class="generate-hint">{{ t('videoStudio.generateHint') }}</p>
      </section>

      <section class="card panel result-panel">
        <div class="panel-block">
          <div class="block-title">
            {{ t('videoStudio.resultTitle') }}
            <span v-if="task" class="status-chip" :class="task.status">{{ statusLabel }}</span>
          </div>

          <div v-if="task && task.status === 'processing'" class="result-state">
            <Loader2 :size="26" class="animate-spin" />
            <div class="state-title">{{ t('videoStudio.statusProcessing') }}</div>
            <div class="state-desc">{{ t('videoStudio.elapsed', { s: elapsed }) }}</div>
          </div>

          <div v-else-if="task && task.status === 'failed'" class="result-state">
            <X :size="24" />
            <div class="state-title">{{ t('videoStudio.statusFailed') }}</div>
            <div class="state-desc error-text">{{ taskError }}</div>
          </div>

          <video v-else-if="activeUrl" :src="activeUrl" class="result-video" controls playsinline />

          <div v-else class="result-state">
            <Film :size="30" :stroke-width="1.3" />
            <div class="state-title">{{ t('videoStudio.resultEmpty') }}</div>
            <div class="state-desc">{{ t('videoStudio.resultEmptyDesc') }}</div>
          </div>

          <div v-if="activeUrl" class="result-actions">
            <a class="btn btn-sm btn-primary" :href="activeUrl" :download="downloadName">
              <Download :size="12" /> {{ t('videoStudio.download') }}
            </a>
            <a class="btn btn-sm btn-ghost" :href="activeUrl" target="_blank" rel="noopener">
              <ExternalLink :size="12" /> {{ t('videoStudio.open') }}
            </a>
          </div>
        </div>

        <div class="panel-block history-block">
          <div class="block-title">{{ t('videoStudio.historyTitle') }}</div>
          <div v-if="!history.length" class="ref-empty">{{ t('videoStudio.historyEmpty') }}</div>
          <div v-else class="history-list">
            <button
              v-for="h in history"
              :key="h.id + h.createdAt"
              class="history-item"
              :class="{ active: preview && preview.id === h.id && preview.createdAt === h.createdAt }"
              @click="preview = h"
            >
              <div class="history-main">
                <div class="history-prompt">{{ h.prompt || t('videoStudio.noPrompt') }}</div>
                <div class="history-meta">{{ h.model }} · {{ formatTime(h.createdAt) }}</div>
              </div>
              <Play :size="12" />
            </button>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'
import {
  Download, ExternalLink, Film, Loader2, Music, Play, Plus, Sparkles, X,
} from 'lucide-vue-next'
import { aiConfigAPI, taskAPI, uploadAPI } from '~/composables/useApi'
import { mapError, toastError } from '~/composables/useToast'

type Kind = 'image' | 'video' | 'audio'
interface MediaItem { url: string; name: string }
interface HistoryItem { id: number; url: string; prompt: string; model: string; createdAt: number }

const { t } = useI18n()

const DURATIONS = [5, 10, 15]
const ASPECTS = ['16:9', '9:16', '1:1', '4:3', '3:4']
const HISTORY_KEY = 'hb-video-studio-history'
const HISTORY_MAX = 12

const loadingConfigs = ref(true)
const configs = ref<any[]>([])
const selectedConfigId = ref<number | null>(null)
const selectedModel = ref('')

const prompt = ref('')
const refs = reactive<Record<Kind, MediaItem[]>>({ image: [], video: [], audio: [] })
const uploading = reactive<Record<Kind, boolean>>({ image: false, video: false, audio: false })
const duration = ref(5)
const aspectRatio = ref('16:9')
const generateAudio = ref(true)

const submitting = ref(false)
const task = ref<any>(null)
const elapsed = ref(0)
const history = ref<HistoryItem[]>([])
const preview = ref<HistoryItem | null>(null)

const fileInputs: Partial<Record<Kind, HTMLInputElement | null>> = {}

const activeConfigs = computed(() =>
  configs.value
    .filter(c => c.is_active ?? c.isActive ?? true)
    .sort((a, b) => (b.priority || 0) - (a.priority || 0)),
)
const currentConfig = computed(() => activeConfigs.value.find(c => c.id === selectedConfigId.value) || null)
const modelOptions = computed<string[]>(() => {
  const raw = currentConfig.value?.model
  if (Array.isArray(raw)) return raw
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed : [raw]
    } catch {
      return [raw]
    }
  }
  return []
})

const limits = computed<Record<Kind, number>>(() => {
  const provider = String(currentConfig.value?.provider || '').toLowerCase()
  return provider === 'aliyun'
    ? { image: 10, video: 5, audio: 5 }
    : { image: 9, video: 3, audio: 3 }
})

const refGroups = computed(() => [
  { kind: 'image' as Kind, label: t('videoStudio.refImage'), accept: 'image/*', items: refs.image },
  { kind: 'video' as Kind, label: t('videoStudio.refVideo'), accept: 'video/*', items: refs.video },
  { kind: 'audio' as Kind, label: t('videoStudio.refAudio'), accept: 'audio/*', items: refs.audio },
])

const resultUrl = computed(() => {
  const localPath = task.value?.localPath || task.value?.local_path
  if (localPath) return withSlash(String(localPath))
  return task.value?.resultUrl || task.value?.result_url || ''
})
const activeUrl = computed(() => preview.value?.url || resultUrl.value)
const downloadName = computed(() => `huobao-video-${task.value?.id || preview.value?.id || 'clip'}.mp4`)
const statusLabel = computed(() => {
  const s = task.value?.status
  if (s === 'processing') return t('videoStudio.statusProcessing')
  if (s === 'completed') return t('videoStudio.statusCompleted')
  if (s === 'failed') return t('videoStudio.statusFailed')
  return s || ''
})
const taskError = computed(() => {
  const raw = task.value?.errorMsg || task.value?.error
  if (!raw) return ''
  return mapError(raw, { fallback: t('videoStudio.statusFailed') })
})

let pollTimer: ReturnType<typeof setInterval> | null = null
let elapsedTimer: ReturnType<typeof setInterval> | null = null

watch(selectedConfigId, () => {
  selectedModel.value = modelOptions.value[0] || ''
  for (const kind of ['image', 'video', 'audio'] as Kind[]) {
    if (refs[kind].length > limits.value[kind]) refs[kind].splice(limits.value[kind])
  }
})

function withSlash(url: string) {
  if (!url) return ''
  return /^https?:\/\//i.test(url) || url.startsWith('/') ? url : `/${url}`
}

function setFileInput(kind: Kind, el: any) {
  fileInputs[kind] = el as HTMLInputElement | null
}

function pick(kind: Kind) {
  fileInputs[kind]?.click()
}

async function onFiles(kind: Kind, e: Event) {
  const input = e.target as HTMLInputElement
  const files = Array.from(input.files || [])
  input.value = ''
  if (!files.length) return
  uploading[kind] = true
  try {
    for (const file of files) {
      if (refs[kind].length >= limits.value[kind]) {
        const type = kind === 'image' ? t('videoStudio.refImage') : kind === 'video' ? t('videoStudio.refVideo') : t('videoStudio.refAudio')
        toast.error(t('videoStudio.limitReached', { type, n: limits.value[kind] }))
        break
      }
      const res = await uploadAPI[kind](file)
      refs[kind].push({ url: res.path || res.url, name: file.name })
    }
  } catch (err) {
    toastError(err)
  } finally {
    uploading[kind] = false
  }
}

async function generate() {
  if (!currentConfig.value) return toast.error(t('videoStudio.noModelTitle'))
  if (!selectedModel.value) return toast.error(t('videoStudio.modelRequired'))
  const hasRefs = refs.image.length + refs.video.length + refs.audio.length > 0
  if (!prompt.value.trim() && !hasRefs) return toast.error(t('videoStudio.needInput'))
  if (refs.audio.length && !refs.image.length && !refs.video.length) {
    return toast.error(t('videoStudio.audioNeedsVisual'))
  }

  submitting.value = true
  preview.value = null
  elapsed.value = 0
  try {
    const created = await taskAPI.generate({
      type: 'video',
      config_id: currentConfig.value.id,
      model: selectedModel.value,
      prompt: prompt.value.trim(),
      reference_image_urls: refs.image.map(i => i.url),
      reference_video_urls: refs.video.map(i => i.url),
      reference_audio_urls: refs.audio.map(i => i.url),
      duration: duration.value,
      aspect_ratio: aspectRatio.value,
      generate_audio: generateAudio.value,
    })
    task.value = created
    startPolling(created.id)
  } catch (err) {
    toastError(err)
  } finally {
    submitting.value = false
  }
}

function startPolling(id: number) {
  stopPolling()
  pollTimer = setInterval(async () => {
    try {
      const latest = await taskAPI.get(id)
      if (!latest) return
      task.value = latest
      if (latest.status === 'completed') {
        stopPolling()
        saveHistory(latest)
      } else if (latest.status === 'failed') {
        stopPolling()
      }
    } catch {
      // 网络抖动时继续轮询
    }
  }, 3000)
  elapsedTimer = setInterval(() => { elapsed.value += 1 }, 1000)
}

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
  if (elapsedTimer) { clearInterval(elapsedTimer); elapsedTimer = null }
}

function saveHistory(record: any) {
  const url = record.localPath
    ? withSlash(String(record.localPath))
    : record.resultUrl || ''
  if (!url) return
  const item: HistoryItem = {
    id: record.id,
    url,
    prompt: record.prompt || prompt.value.trim(),
    model: record.model || selectedModel.value,
    createdAt: Date.now(),
  }
  history.value.unshift(item)
  history.value = history.value.slice(0, HISTORY_MAX)
  localStorage.setItem(HISTORY_KEY, JSON.stringify(history.value))
}

function loadHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY)
    const list = raw ? JSON.parse(raw) : []
    if (Array.isArray(list)) history.value = list.slice(0, HISTORY_MAX)
  } catch {
    history.value = []
  }
}

function formatTime(ts: number) {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

onMounted(async () => {
  loadHistory()
  try {
    const list = await aiConfigAPI.list('video')
    configs.value = Array.isArray(list) ? list : []
    if (activeConfigs.value.length) {
      selectedConfigId.value = activeConfigs.value[0].id
      selectedModel.value = modelOptions.value[0] || ''
    }
  } catch (err) {
    toastError(err)
  } finally {
    loadingConfigs.value = false
  }
})

onBeforeUnmount(stopPolling)
</script>

<style scoped>
.vstudio {
  height: 100%;
  overflow-y: auto;
  padding: 20px 24px 28px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.vstudio-head {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 20px;
  flex-wrap: wrap;
}
.head-copy h1 {
  margin: 0;
  font-size: 20px;
  font-weight: 650;
  color: var(--text-0);
}
.head-copy p {
  margin: 5px 0 0;
  font-size: 12px;
  color: var(--text-2);
}

.model-bar {
  display: flex;
  align-items: flex-end;
  gap: 10px;
  flex-wrap: wrap;
}
.model-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.model-field label {
  font-size: 11px;
  color: var(--text-2);
}
.field-select,
.field-textarea {
  background: var(--bg-input);
  border: 1px solid var(--surface-outline);
  border-radius: 8px;
  color: var(--text-0);
  font-size: 12px;
  padding: 7px 9px;
  outline: none;
}
.field-select {
  min-width: 200px;
}
.field-select:focus,
.field-textarea:focus {
  border-color: var(--accent);
}
.provider-tag {
  font-size: 10px;
  padding: 3px 8px;
  border-radius: 999px;
  background: var(--bg-2);
  color: var(--text-2);
  margin-bottom: 6px;
}

.vstudio-state {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  color: var(--text-2);
  padding: 40px;
}

.vstudio-body {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 0.85fr);
  gap: 16px;
  align-items: start;
}
.panel {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.panel-block {
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.block-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-0);
  display: flex;
  align-items: center;
  gap: 8px;
}
.block-hint {
  font-size: 10px;
  font-weight: 400;
  color: var(--text-3);
}
.field-textarea {
  width: 100%;
  resize: vertical;
  line-height: 1.55;
  font-family: inherit;
}

.ref-group {
  border: 1px solid var(--surface-outline);
  border-radius: 9px;
  padding: 9px 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ref-head {
  display: flex;
  align-items: center;
  gap: 8px;
}
.ref-title {
  font-size: 11px;
  color: var(--text-1);
  font-weight: 600;
}
.ref-count {
  font-size: 10px;
  color: var(--text-3);
  margin-right: auto;
}
.ref-items {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.ref-item {
  position: relative;
  width: 72px;
  height: 60px;
  border-radius: 7px;
  overflow: hidden;
  border: 1px solid var(--surface-outline);
  background: var(--bg-2);
}
.ref-item img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.ref-file {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 3px;
  color: var(--text-2);
  padding: 4px;
}
.ref-file span {
  font-size: 9px;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ref-del {
  position: absolute;
  top: 3px;
  right: 3px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  border: none;
  background: rgba(0, 0, 0, 0.55);
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.ref-empty {
  font-size: 11px;
  color: var(--text-3);
}

.options-block {
  flex-direction: row;
  flex-wrap: wrap;
  gap: 14px;
}
.option-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 11px;
  color: var(--text-2);
}
.switch-field {
  flex-direction: row;
  align-items: center;
  gap: 9px;
}
.switch {
  width: 32px;
  height: 18px;
  border-radius: 999px;
  border: none;
  background: var(--bg-3);
  position: relative;
  cursor: pointer;
  transition: background 0.15s;
}
.switch.on {
  background: var(--accent);
}
.switch-dot {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: #fff;
  transition: transform 0.15s;
}
.switch.on .switch-dot {
  transform: translateX(14px);
}

.generate-btn {
  width: 100%;
  justify-content: center;
}
.generate-hint {
  margin: -6px 0 0;
  font-size: 10px;
  color: var(--text-3);
  text-align: center;
}

.result-panel {
  position: sticky;
  top: 0;
}
.result-state {
  min-height: 220px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 9px;
  color: var(--text-2);
  background: var(--bg-1);
  border-radius: 9px;
  padding: 20px;
  text-align: center;
}
.state-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-1);
}
.state-desc {
  font-size: 11px;
  color: var(--text-3);
  max-width: 320px;
  line-height: 1.6;
}
.error-text {
  color: var(--danger, #dc2626);
}
.result-video {
  width: 100%;
  border-radius: 9px;
  background: #000;
  max-height: 420px;
}
.result-actions {
  display: flex;
  gap: 8px;
}
.status-chip {
  font-size: 10px;
  font-weight: 500;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--bg-2);
  color: var(--text-2);
}
.status-chip.completed {
  background: rgba(22, 163, 74, 0.12);
  color: #16a34a;
}
.status-chip.failed {
  background: rgba(220, 38, 38, 0.12);
  color: #dc2626;
}
.status-chip.processing {
  background: rgba(79, 70, 229, 0.12);
  color: var(--accent);
}

.history-block {
  border-top: 1px solid var(--surface-outline);
  padding-top: 14px;
}
.history-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 260px;
  overflow-y: auto;
}
.history-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: var(--bg-1);
  text-align: left;
  cursor: pointer;
  color: var(--text-2);
}
.history-item:hover,
.history-item.active {
  border-color: var(--accent);
}
.history-main {
  min-width: 0;
  flex: 1;
}
.history-prompt {
  font-size: 11px;
  color: var(--text-1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.history-meta {
  font-size: 10px;
  color: var(--text-3);
  margin-top: 2px;
}

@media (max-width: 980px) {
  .vstudio-body {
    grid-template-columns: minmax(0, 1fr);
  }
  .result-panel {
    position: static;
  }
  .field-select {
    min-width: 150px;
  }
}
</style>
