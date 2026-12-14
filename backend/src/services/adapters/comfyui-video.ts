/**
 * ComfyUI 视频 Provider Adapter
 *
 * 配置（存于 ai_service_configs.settings）：
 * - comfy_workflow: API 格式工作流 JSON（模板，可含占位符）
 * - comfy_workflow_name: 工作流显示名（仅展示）
 * - comfy_megapixels: 画布目标百万像素（默认 0.7）
 *
 * 模板占位符：
 * - ${prompt}          提示词
 * - ${image_1}...${image_9}  参考图槽位（LoadImage 节点的 image 字段）
 * - ${video_1}...${video_3}  参考视频槽位（LoadVideo 节点的 file 字段）
 * - ${audio_1}...${audio_3}  参考音频槽位（LoadAudio 节点的 audio 字段）
 * - ${width} ${height} 按项目画幅与 megapixels 自动计算，32 对齐
 * - ${duration}        视频时长（秒）
 * - ${seed}            随机种子
 * - ${aspect_ratio}    项目画幅（如 16:9）
 * - ${resolution}      分辨率档位（如 720p）
 *
 * 未使用的图片/视频/音频槽位节点会从工作流中移除，并清理指向它的连线；
 * 依赖某槽位的节点（如 LoadVideo 后的 GetVideoComponents）用 `_meta.hb_slot`
 * 标记同名槽位，会随槽位一起移除。
 * 音频槽位可用 `_meta.hb_fallback: "silence"` 声明缺省兜底：本次没有参考音频时
 * 自动上传 1 秒静音填充该槽位，避免音频合并节点因缺少输入而校验失败。
 * 提供的素材多于槽位时，按顺序保留前 N 个。
 */
import fs from 'node:fs'
import type {
  AIConfig,
  ProviderRequest,
  VideoGenerationRecord,
  VideoGenResponse,
  VideoPollResponse,
  VideoProviderAdapter,
} from './types.js'
import { joinProviderUrl } from './url.js'
import { getAbsolutePath } from '../../utils/storage.js'

const MEDIA_SLOT_RE = /^\$\{(image|audio|video)_(\d+)\}$/
const VIDEO_FILE_RE = /\.(mp4|webm|mov|mkv|gif)$/i

const EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/wave': '.wav',
  'audio/mp4': '.m4a',
  'audio/m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/ogg': '.ogg',
  'audio/flac': '.flac',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-matroska': '.mkv',
}

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
}

export class ComfyUIVideoAdapter implements VideoProviderAdapter {
  provider = 'comfyui'

  async buildGenerateRequest(config: AIConfig, record: VideoGenerationRecord): Promise<ProviderRequest> {
    const baseUrl = (config.baseUrl || '').trim()
    if (!baseUrl) throw new Error('ComfyUI 配置缺少 Base URL（例如 http://127.0.0.1:8188）')

    const graph = parseWorkflow(config.workflow)
    const imageUrls = parseMediaList(record.referenceImageUrls)
    const audioUrls = parseMediaList(record.referenceAudioUrls)
    const videoUrls = parseMediaList(record.referenceVideoUrls)

    // 无音频但模板声明了静音兜底时，用静音占位，避免音频节点缺少输入
    if (audioUrls.length === 0 && hasFallbackSlot(graph, 'LoadAudio', 'audio', 'audio')) {
      audioUrls.push(SILENT_WAV_DATA_URL)
    }

    const imageNames: string[] = []
    for (let i = 0; i < imageUrls.length; i++) {
      imageNames.push(await uploadReference(baseUrl, record.id, imageUrls[i], 'image', i + 1))
    }
    const audioNames: string[] = []
    for (let i = 0; i < audioUrls.length; i++) {
      audioNames.push(await uploadReference(baseUrl, record.id, audioUrls[i], 'audio', i + 1))
    }
    const videoNames: string[] = []
    for (let i = 0; i < videoUrls.length; i++) {
      videoNames.push(await uploadReference(baseUrl, record.id, videoUrls[i], 'video', i + 1))
    }

    applyMediaSlots(graph, 'LoadImage', 'image', 'image', imageNames)
    applyMediaSlots(graph, 'LoadAudio', 'audio', 'audio', audioNames)
    applyMediaSlots(graph, 'LoadVideo', 'file', 'video', videoNames)

    const canvas = computeCanvas(record.aspectRatio, config.megapixels)
    const vars: Record<string, string | number> = {
      prompt: normalizeComfyPrompt(record.prompt, usesH3Tags(graph)),
      width: canvas.width,
      height: canvas.height,
      duration: typeof record.duration === 'number' && record.duration > 0 ? record.duration : 5,
      seed: typeof record.seed === 'number' && Number.isFinite(record.seed) ? record.seed : randomSeed(),
      aspect_ratio: record.aspectRatio || '',
      resolution: record.resolution || '',
    }
    substitutePlaceholders(graph, vars)

    return {
      url: joinProviderUrl(baseUrl, '', '/prompt'),
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {
        prompt: graph,
        client_id: `huobao-${record.id}-${Date.now()}`,
      },
    }
  }

  parseGenerateResponse(result: any): VideoGenResponse {
    if (result?.error) {
      throw new Error(`ComfyUI 拒绝工作流：${stringifyShort(result.error)}`)
    }
    if (result?.node_errors && Object.keys(result.node_errors).length > 0) {
      throw new Error(`ComfyUI 工作流节点校验失败：${stringifyShort(result.node_errors)}`)
    }
    const promptId = result?.prompt_id
    if (!promptId) throw new Error('ComfyUI 响应缺少 prompt_id')
    return { isAsync: true, taskId: String(promptId) }
  }

  buildPollRequest(config: AIConfig, taskId: string): ProviderRequest {
    return {
      url: joinProviderUrl(config.baseUrl, '', `/history/${encodeURIComponent(taskId)}`),
      method: 'GET',
      headers: {},
      body: undefined,
    }
  }

  parsePollResponse(result: any): VideoPollResponse {
    const entry = firstHistoryEntry(result)
    if (!entry) return { status: 'pending' }

    const status = entry.status || {}
    if (status.status_str === 'error') {
      return { status: 'failed', error: extractExecutionError(status) }
    }
    const completed = status.completed === true || (!status.status_str && !!entry.outputs)
    if (!completed) return { status: 'processing' }

    const videoUrl = findVideoUrl(entry.outputs)
    if (!videoUrl) {
      return { status: 'failed', error: '工作流已完成但未找到视频输出，请确认模板中保留了 SaveVideo 等输出节点' }
    }
    return { status: 'completed', videoUrl }
  }

  extractVideoUrl(result: any): string | null {
    const entry = firstHistoryEntry(result)
    return entry ? findVideoUrl(entry.outputs) : null
  }
}

// ============ 提示词引用标记 ============

/**
 * 火宝内部引用：@图片N（分镜参考图）、音色参考音频N（角色音色）。
 * MiniMax H3 等工作流用 <Picture N> / <Audio N> 绑定参考素材，这里做等价转换；
 * 其他工作流没有该约定，保留角色名、去掉槽位标记即可。
 */
export function normalizeComfyPrompt(prompt?: string | null, useH3Tags = true): string {
  const text = String(prompt || '')
  if (useH3Tags) {
    return text
      .replace(/@图片(\d+)/g, '<Picture $1>')
      .replace(/音色参考音频(\d+)/g, '<Audio $1>')
  }
  return text
    .replace(/@图片\d+/g, '@')
    .replace(/（音色参考音频\d+）/g, '')
}

/** 工作流是否使用 MiniMax H3 的 <Picture N>/<Audio N> 参考素材语法 */
function usesH3Tags(graph: Record<string, any>): boolean {
  return Object.values(graph).some(
    node => typeof node?.class_type === 'string' && node.class_type.startsWith('MiniMaxH3'),
  )
}

// ============ 工作流解析与占位符替换 ============

function parseWorkflow(raw?: string | null): Record<string, any> {
  const text = (raw || '').trim()
  if (!text) {
    throw new Error('ComfyUI 配置缺少工作流 JSON，请到「设置」导入或粘贴 API 格式工作流')
  }
  let parsed: any
  try {
    parsed = JSON.parse(text)
  } catch (err: any) {
    throw new Error(`ComfyUI 工作流 JSON 解析失败：${err?.message || err}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('ComfyUI 工作流必须是 API 格式的节点对象（键为节点 ID）')
  }
  if (Array.isArray(parsed.nodes) && Array.isArray(parsed.links)) {
    throw new Error('检测到 UI 格式工作流，请在 ComfyUI 中使用「导出（API）」后再粘贴')
  }
  return structuredClone(parsed)
}

function parseMediaList(raw?: string | null): string[] {
  if (!raw) return []
  const text = raw.trim()
  if (!text) return []
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text)
      if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === 'string' && !!v.trim())
    } catch {
      // 不是 JSON 数组时按单个 URL 处理
    }
  }
  return [text]
}

/** 替换图片/视频/音频槽位，多余槽位节点删除并清理连线 */
function applyMediaSlots(
  graph: Record<string, any>,
  classType: string,
  inputKey: string,
  kind: 'image' | 'audio' | 'video',
  names: string[],
) {
  const slots = Object.entries(graph)
    .map(([id, node]) => {
      const value = node?.class_type === classType ? node?.inputs?.[inputKey] : undefined
      const match = typeof value === 'string' ? value.match(MEDIA_SLOT_RE) : null
      if (!match || match[1] !== kind) return null
      return { id, node, slot: Number(match[2]) }
    })
    .filter((v): v is { id: string; node: any; slot: number } => !!v)
    .sort((a, b) => a.slot - b.slot)

  // 工作流容量有限时（如单镜头模板提供 9 个参考图槽位），按顺序保留前 N 个，多余素材忽略
  if (names.length > slots.length) {
    const label = MEDIA_LABEL[kind]
    console.warn(
      `[comfyui] 工作流模板只提供 ${slots.length} 个${label}槽位，` +
      `已忽略多余的 ${names.length - slots.length} 个（本次提交 ${names.length} 个）`,
    )
  }
  const applied = names.slice(0, slots.length)

  const removed = new Set<string>()
  const unusedSlots = new Set<string>()
  slots.forEach(({ id, node, slot }, index) => {
    if (index < applied.length) {
      node.inputs[inputKey] = applied[index]
    } else {
      delete graph[id]
      removed.add(id)
      unusedSlots.add(`${kind}_${slot}`)
    }
  })

  if (removed.size) {
    // 随槽位一起删除的依赖节点（如 GetVideoComponents），通过 _meta.hb_slot 标记
    if (unusedSlots.size) {
      for (const [id, node] of Object.entries(graph)) {
        const tag = node?._meta?.hb_slot
        if (typeof tag === 'string' && unusedSlots.has(tag)) {
          delete graph[id]
          removed.add(id)
        }
      }
    }
    for (const node of Object.values(graph)) {
      const inputs = (node as any)?.inputs
      if (!inputs) continue
      for (const [key, value] of Object.entries(inputs)) {
        if (Array.isArray(value) && value.length === 2 && removed.has(String(value[0]))) {
          delete inputs[key]
        }
      }
    }
  }
}

const MEDIA_LABEL = { image: '参考图', audio: '参考音频', video: '参考视频' } as const

/** 工作流是否给某类媒体槽位声明了缺失兜底（_meta.hb_fallback: "silence"） */
function hasFallbackSlot(
  graph: Record<string, any>,
  classType: string,
  inputKey: string,
  kind: 'image' | 'audio' | 'video',
): boolean {
  return Object.values(graph).some((node: any) => {
    if (node?.class_type !== classType || node?._meta?.hb_fallback !== 'silence') return false
    const value = node?.inputs?.[inputKey]
    const match = typeof value === 'string' ? value.match(MEDIA_SLOT_RE) : null
    return !!match && match[1] === kind
  })
}

/** 1 秒 16kHz 单声道静音 WAV（data URL） */
function silentWavDataUrl(seconds = 1, sampleRate = 16000): string {
  const frames = Math.round(seconds * sampleRate)
  const dataSize = frames * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataSize, 40)
  return 'data:audio/wav;base64,' + buf.toString('base64')
}

const SILENT_WAV_DATA_URL = silentWavDataUrl()

function substitutePlaceholders(node: any, vars: Record<string, string | number>) {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) node[i] = substitutePlaceholders(node[i], vars)
    return node
  }
  if (node && typeof node === 'object') {
    for (const key of Object.keys(node)) node[key] = substitutePlaceholders(node[key], vars)
    return node
  }
  if (typeof node !== 'string') return node

  const exact = node.match(/^\$\{([a-zA-Z0-9_]+)\}$/)
  if (exact && exact[1] in vars) return vars[exact[1]]
  return node.replace(/\$\{([a-zA-Z0-9_]+)\}/g, (m, key) => (key in vars ? String(vars[key]) : m))
}

// ============ 参考素材上传 ============

async function uploadReference(
  baseUrl: string,
  recordId: number,
  src: string,
  kind: 'image' | 'audio' | 'video',
  index: number,
): Promise<string> {
  const { bytes, mime } = await loadMediaBytes(src)
  const defaultExt = kind === 'image' ? '.jpg' : kind === 'audio' ? '.wav' : '.mp4'
  const ext = EXT_BY_MIME[mime.toLowerCase()] || extFromSrc(src) || defaultExt
  const filename = `huobao_${recordId}_${kind}_${index}_${Date.now()}${ext}`

  const form = new FormData()
  form.append('image', new Blob([new Uint8Array(bytes)], { type: mime }), filename)
  form.append('type', 'input')

  const resp = await fetch(joinProviderUrl(baseUrl, '', '/upload/image'), {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(120_000),
  })
  if (!resp.ok) {
    throw new Error(`ComfyUI 上传${MEDIA_LABEL[kind]}失败：HTTP ${resp.status} ${await safeText(resp)}`)
  }
  const data: any = await resp.json().catch(() => null)
  if (!data?.name) throw new Error('ComfyUI 上传响应缺少文件名')
  return String(data.name)
}

async function loadMediaBytes(src: string): Promise<{ bytes: Uint8Array; mime: string }> {
  if (src.startsWith('data:')) {
    const match = src.match(/^data:([^;,]+)?(;base64)?,([\s\S]*)$/)
    if (!match) throw new Error('无法解析参考素材 data URL')
    const mime = match[1] || 'application/octet-stream'
    const buf = match[2] ? Buffer.from(match[3], 'base64') : Buffer.from(decodeURIComponent(match[3]), 'utf8')
    return { bytes: buf, mime }
  }

  if (/^https?:\/\//i.test(src)) {
    const resp = await fetch(src, { signal: AbortSignal.timeout(120_000) })
    if (!resp.ok) throw new Error(`下载参考素材失败：HTTP ${resp.status}`)
    const buf = new Uint8Array(await resp.arrayBuffer())
    const mime = (resp.headers.get('content-type') || '').split(';')[0].trim() || mimeFromExt(src)
    return { bytes: buf, mime }
  }

  const relative = src.replace(/^\/+/, '')
  const filePath = getAbsolutePath(relative)
  return { bytes: fs.readFileSync(filePath), mime: mimeFromExt(relative) }
}

function mimeFromExt(src: string): string {
  const lower = src.split('?')[0].toLowerCase()
  const ext = lower.match(/\.[a-z0-9]+$/)?.[0] || ''
  return MIME_BY_EXT[ext] || 'application/octet-stream'
}

function extFromSrc(src: string): string {
  const ext = src.split('?')[0].toLowerCase().match(/\.[a-z0-9]{2,5}$/)?.[0]
  return ext && EXT_BY_MIME[mimeFromExt(ext)] ? ext : ''
}

// ============ 画幅计算 ============

/** 按项目画幅与目标百万像素计算宽高，并做 32 对齐（H3 等模型的常规画布规则） */
export function computeCanvas(aspectRatio?: string | null, megapixels?: number | null) {
  const ratio = parseAspectRatio(aspectRatio) ?? 16 / 9
  const mp = typeof megapixels === 'number' && Number.isFinite(megapixels) && megapixels > 0 ? megapixels : 0.7
  const area = mp * 1024 * 1024
  const width = align32(Math.sqrt(area * ratio))
  const height = align32(Math.sqrt(area / ratio))
  return { width, height }
}

function parseAspectRatio(value?: string | null): number | null {
  if (!value) return null
  const match = value.match(/^(\d+(?:\.\d+)?)\s*[:：/xX]\s*(\d+(?:\.\d+)?)$/)
  if (!match) return null
  const w = Number(match[1])
  const h = Number(match[2])
  return w > 0 && h > 0 ? w / h : null
}

function align32(value: number): number {
  return Math.max(32, Math.round(value / 32) * 32)
}

function randomSeed(): number {
  return Math.floor(Math.random() * 2 ** 47)
}

// ============ 结果解析 ============

function firstHistoryEntry(result: any): any | null {
  if (!result || typeof result !== 'object') return null
  const values = Object.values(result)
  return values.length ? (values[0] as any) : null
}

function findVideoUrl(outputs: any): string | null {
  // 返回相对 /view 地址；generation.ts 会以轮询 URL 为基准补全 origin
  const files: any[] = []
  for (const output of Object.values(outputs || {})) {
    for (const value of Object.values((output || {}) as any)) {
      if (!Array.isArray(value)) continue
      for (const item of value) {
        if (item && typeof item === 'object' && typeof item.filename === 'string') files.push(item)
      }
    }
  }
  if (!files.length) return null
  const file = files.find(f => VIDEO_FILE_RE.test(f.filename)) || files[0]
  return `/view?${new URLSearchParams({
    filename: file.filename,
    subfolder: file.subfolder || '',
    type: file.type || 'output',
  }).toString()}`
}

function extractExecutionError(status: any): string {
  const messages = Array.isArray(status?.messages) ? status.messages : []
  for (const message of messages) {
    if (Array.isArray(message) && message[0] === 'execution_error') {
      const detail = message[1] || {}
      return String(detail.exception_message || detail.exception_type || 'ComfyUI 工作流执行失败')
    }
  }
  return 'ComfyUI 工作流执行失败'
}

function stringifyShort(value: any): string {
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    return text.length > 300 ? `${text.slice(0, 300)}…` : text
  } catch {
    return String(value)
  }
}

async function safeText(resp: Response): Promise<string> {
  try {
    return (await resp.text()).slice(0, 300)
  } catch {
    return ''
  }
}
