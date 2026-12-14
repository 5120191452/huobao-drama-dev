import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import { db, getInsertId, schema } from '../db/index.js'
import { success, notFound, created, badRequest, now } from '../utils/response.js'
import { toSnakeCase } from '../utils/transform.js'
import { joinProviderUrl } from '../services/adapters/url.js'
import { isOfficialProvider, parseConfigTemperature, parseConfigComfySettings } from '../services/ai.js'
import { getFiremuxPricingSnapshot, isFiremuxBaseUrl } from '../services/firemux-pricing.js'
import { assertSafeProbeUrl, SsrfBlockedError } from '../utils/ssrf-guard.js'
import { redactUrl, logTaskError, logTaskProgress, logTaskSuccess } from '../utils/task-logger.js'

const app = new Hono()

/** 脱敏 API Key：保留前缀与后 4 位供核对，不向客户端下发明文密钥 */
export function maskApiKey(raw?: string | null): string {
  const s = String(raw || '').trim()
  if (!s) return ''
  if (s.length <= 8) return '****'
  return `${s.slice(0, 3)}****${s.slice(-4)}`
}

/** 归一化 temperature 入参：null=未设置；合法值 0~2；非法抛错 */
function normalizeTemperature(v: any): number | null {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  if (!Number.isFinite(n) || n < 0 || n > 2) throw new Error('invalid temperature')
  return n
}

/** 把 settings JSON 中的 temperature / ComfyUI 工作流透出为顶层字段，并对 api_key 执行全链路脱敏 */
function withParsedFields(r: any) {
  const hasApiKey = Boolean(String(r.apiKey || '').trim())
  const comfy = parseConfigComfySettings(r.settings)
  return {
    ...toSnakeCase(r),
    api_key: '',
    has_api_key: hasApiKey,
    api_key_masked: maskApiKey(r.apiKey),
    is_firemux: isFiremuxBaseUrl(r.baseUrl),
    model: r.model ? JSON.parse(r.model) : [],
    temperature: parseConfigTemperature(r.settings),
    comfy_workflow: comfy.workflow || '',
    comfy_workflow_name: comfy.workflowName || '',
    comfy_megapixels: comfy.megapixels ?? 0.7,
  }
}

/** 将请求体中的 ComfyUI 工作流配置合并进 settings；非法 JSON 直接抛错 */
function applyComfySettings(body: any, settings: Record<string, any>) {
  if ('comfy_workflow' in body) {
    const workflow = String(body.comfy_workflow || '').trim()
    if (!workflow) {
      delete settings.comfy_workflow
    } else {
      let parsed: any
      try {
        parsed = JSON.parse(workflow)
      } catch {
        throw new Error('工作流 JSON 解析失败，请粘贴 ComfyUI「导出（API）」格式的 JSON')
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('工作流必须是 API 格式的节点对象（键为节点 ID）')
      }
      settings.comfy_workflow = workflow
    }
  }
  if ('comfy_workflow_name' in body) {
    const name = String(body.comfy_workflow_name || '').trim()
    if (name) settings.comfy_workflow_name = name
    else delete settings.comfy_workflow_name
  }
  if ('comfy_megapixels' in body) {
    if (body.comfy_megapixels === null || body.comfy_megapixels === '') {
      delete settings.comfy_megapixels
    } else {
      const mp = Number(body.comfy_megapixels)
      if (!Number.isFinite(mp) || mp <= 0 || mp > 16) throw new Error('画布像素量须为 0 到 16 之间的数字')
      settings.comfy_megapixels = mp
    }
  }
}

function bearerHeaders(apiKey?: string, withJson = false) {
  const headers: Record<string, string> = {}
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  if (withJson) headers['Content-Type'] = 'application/json'
  return headers
}

function geminiHeaders(apiKey?: string, withJson = false) {
  const headers: Record<string, string> = {}
  if (apiKey) {
    headers['x-goog-api-key'] = apiKey
  }
  if (withJson) headers['Content-Type'] = 'application/json'
  return headers
}

function anthropicHeaders(apiKey?: string, withJson = false) {
  const headers: Record<string, string> = {
    'anthropic-version': '2023-06-01',
  }
  if (apiKey) headers['x-api-key'] = apiKey
  if (withJson) headers['Content-Type'] = 'application/json'
  return headers
}

function buildProbe(serviceType: string, provider: string, baseUrl: string, model?: string, apiKey?: string) {
  const p = provider.toLowerCase()
  const m = model || ''

  if (p === 'gemini') {
    // 探针统一走 generateContent:文本运行时(AI SDK)走的就是它,官方与中转站都支持;
    // interactions 端点很多中转站未配置,探它会误报 500。
    // 用最小合法请求体而非空体——空体在部分中转站会触发上游认证失败的误报
    const modelName = m || 'gemini-3.1-pro-preview'
    const url = new URL(joinProviderUrl(baseUrl, '/v1beta', `/models/${modelName}:generateContent`))
    if (apiKey) url.searchParams.set('key', apiKey)
    return {
      method: 'POST',
      url: url.toString(),
      headers: geminiHeaders(apiKey, true),
      body: { contents: [{ parts: [{ text: 'hi' }] }] },
    }
  }

  if (p === 'anthropic') {
    const modelName = m || 'claude-sonnet-5-5'
    return {
      method: 'POST',
      url: joinProviderUrl(baseUrl, '/v1', '/messages'),
      headers: anthropicHeaders(apiKey, true),
      body: {
        model: modelName,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      },
    }
  }

  if (p === 'openai') {
    return {
      method: 'GET',
      url: joinProviderUrl(baseUrl, '/v1', '/models'),
      headers: bearerHeaders(apiKey),
      body: undefined,
    }
  }

  if (p === 'volcengine') {
    const path = serviceType === 'video'
      ? '/contents/generations/tasks'
      : serviceType === 'text'
        ? '/chat/completions'
        : '/images/generations'
    return {
      method: 'POST',
      url: joinProviderUrl(baseUrl, '/api/v3', path),
      headers: bearerHeaders(apiKey, true),
      body: {},
    }
  }

  if (p === 'minimax') {
    // MiniMax 仅提供视频服务，空请求体探测鉴权/端点连通性
    return {
      method: 'POST',
      url: joinProviderUrl(baseUrl, '/v2', '/video_generation'),
      headers: bearerHeaders(apiKey, true),
      body: {},
    }
  }

  if (p === 'aliyun') {
    // Wan 3.0 仅支持异步提交；空请求体不会创建计费任务，仅用于验证地域端点与鉴权是否可达。
    return {
      method: 'POST',
      url: joinProviderUrl(baseUrl, '/api/v1', '/services/aigc/video-generation/video-synthesis'),
      headers: {
        ...bearerHeaders(apiKey, true),
        'X-DashScope-Async': 'enable',
      },
      body: {},
    }
  }

  if (p === 'comfyui') {
    // ComfyUI 无需鉴权，探 /system_stats 验证服务与工作流引擎可达
    return {
      method: 'GET',
      url: joinProviderUrl(baseUrl, '', '/system_stats'),
      headers: {},
      body: undefined,
    }
  }

  return {
    method: 'GET',
    url: joinProviderUrl(baseUrl, '', m ? `/${m}` : '/'),
    headers: bearerHeaders(apiKey),
    body: undefined,
  }
}

// GET /ai-configs?service_type=text
app.get('/', async (c) => {
  const serviceType = c.req.query('service_type')
  let rows = await db.select().from(schema.aiServiceConfigs)
  if (serviceType) rows = rows.filter(r => r.serviceType === serviceType)

  const parsed = rows.map(withParsedFields)
  return success(c, parsed)
})

// POST /ai-configs
app.post('/', async (c) => {
  const body = await c.req.json()
  const ts = now()

  // 验证必填字段
  if (!body.service_type || !body.provider) {
    return badRequest(c, '需要 service_type 与 provider')
  }
  if (!isOfficialProvider(body.service_type, body.provider)) {
    return badRequest(c, '不支持的 service_type/provider')
  }

  let temperature: number | null = null
  if ('temperature' in body) {
    try {
      temperature = normalizeTemperature(body.temperature)
    } catch {
      return badRequest(c, 'temperature 须为 0 到 2 之间的数字')
    }
  }

  const settings: Record<string, any> = {}
  if (temperature !== null) settings.temperature = temperature
  try {
    applyComfySettings(body, settings)
  } catch (err: any) {
    return badRequest(c, err.message || 'ComfyUI 工作流配置无效')
  }

  let resolvedApiKey = String(body.api_key || '').trim()
  if (!resolvedApiKey && body.reuse_key_from_config_id) {
    const [donor] = await db.select().from(schema.aiServiceConfigs)
      .where(eq(schema.aiServiceConfigs.id, Number(body.reuse_key_from_config_id)))
    if (donor?.apiKey && isFiremuxBaseUrl(donor.baseUrl) && isFiremuxBaseUrl(body.base_url)) {
      resolvedApiKey = donor.apiKey
    }
  }

  const res = await db.insert(schema.aiServiceConfigs).values({
    serviceType: body.service_type,
    provider: body.provider,
    name: body.name || `${body.provider}-${body.service_type}`,
    baseUrl: body.base_url || '',
    apiKey: resolvedApiKey,
    model: JSON.stringify(body.model || []),
    priority: body.priority || 0,
    isActive: true,
    settings: Object.keys(settings).length ? JSON.stringify(settings) : null,
    createdAt: ts,
    updatedAt: ts,
  })

  const [row] = await db.select().from(schema.aiServiceConfigs)
    .where(eq(schema.aiServiceConfigs.id, getInsertId(res)))

  return created(c, withParsedFields(row))
})

// POST /ai-configs/test
app.post('/test', async (c) => {
  const body = await c.req.json()
  if (!body.service_type || !body.provider || !body.base_url) {
    return badRequest(c, '需要 service_type、provider 与 base_url')
  }
  if (!isOfficialProvider(body.service_type, body.provider)) {
    return badRequest(c, '不支持的 service_type/provider')
  }

  // 编辑态未重填明文 api_key 时，允许按配置 id 读取库内密钥探测
  let effectiveApiKey = typeof body.api_key === 'string' ? body.api_key.trim() : ''
  if (!effectiveApiKey && body.id) {
    const [saved] = await db.select().from(schema.aiServiceConfigs).where(eq(schema.aiServiceConfigs.id, Number(body.id)))
    if (saved) effectiveApiKey = saved.apiKey || ''
  }

  const model = Array.isArray(body.model) ? body.model[0] : body.model
  const probe = buildProbe(body.service_type, body.provider, body.base_url, model, effectiveApiKey)
  const probeUrl = redactUrl(probe.url)

  try {
    await assertSafeProbeUrl(probe.url)
  } catch (err) {
    if (err instanceof SsrfBlockedError) return badRequest(c, err.message)
    throw err
  }

  logTaskProgress('AIConfig', 'probe-start', {
    serviceType: body.service_type,
    provider: body.provider,
    method: probe.method,
    url: probeUrl,
  })

  try {
    const resp = await fetch(probe.url, {
      method: probe.method,
      headers: probe.headers,
      body: probe.body ? JSON.stringify(probe.body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    const text = await resp.text()
    const reachable = [200, 204, 400, 401, 403].includes(resp.status)
    const payload = {
      ok: resp.ok,
      reachable,
      status: resp.status,
      status_text: resp.statusText,
      method: probe.method,
      url: probeUrl,
      message: reachable
        ? (resp.ok ? '端点可访问，认证与路径基本正常' : '端点已响应，请根据状态码判断认证或路径是否正确')
        : '端点未按预期响应，请检查 Base URL 和代理前缀',
      response_preview: text.slice(0, 240),
    }
    if (reachable) {
      logTaskSuccess('AIConfig', 'probe-done', {
        provider: body.provider,
        status: resp.status,
        url: probeUrl,
      })
    } else {
      logTaskError('AIConfig', 'probe-unexpected', {
        provider: body.provider,
        status: resp.status,
        url: probeUrl,
      })
    }
    return success(c, payload)
  } catch (error: any) {
    logTaskError('AIConfig', 'probe-failed', {
      provider: body.provider,
      url: probeUrl,
      error: error.message,
    })
    return success(c, {
      ok: false,
      reachable: false,
      method: probe.method,
      url: probeUrl,
      message: error.message || '请求失败',
      response_preview: '',
    })
  }
})

// GET /ai-configs/firemux-pricing — 返回缓存/实时的 Firemux 模型价格表（供前端预估与单价提示）
app.get('/firemux-pricing', async (c) => {
  const baseUrl = c.req.query('base_url') || undefined
  const snapshot = await getFiremuxPricingSnapshot(baseUrl)
  return success(c, snapshot)
})

// GET /ai-configs/:id
app.get('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const [row] = await db.select().from(schema.aiServiceConfigs).where(eq(schema.aiServiceConfigs.id, id))
  if (!row) return notFound(c)
  return success(c, withParsedFields(row))
})

// PUT /ai-configs/:id
app.put('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const body = await c.req.json()
  const [existing] = await db.select().from(schema.aiServiceConfigs).where(eq(schema.aiServiceConfigs.id, id))
  if (!existing) return notFound(c)

  const serviceType = 'service_type' in body ? body.service_type : existing.serviceType
  const provider = 'provider' in body ? body.provider : existing.provider
  if (!isOfficialProvider(serviceType, provider)) {
    return badRequest(c, '不支持的 service_type/provider')
  }

  const updates: Record<string, any> = { updatedAt: now() }

  if ('service_type' in body) updates.serviceType = body.service_type
  if ('provider' in body) updates.provider = body.provider
  if ('name' in body) updates.name = body.name
  if ('base_url' in body) updates.baseUrl = body.base_url
  // 脱敏保护：前端未输入新密钥（空串）时保留数据库已有密钥；仅显式 clear_api_key 时清空
  if (body.clear_api_key === true) {
    updates.apiKey = ''
  } else if (typeof body.api_key === 'string' && body.api_key.trim() !== '') {
    updates.apiKey = body.api_key.trim()
  }
  if ('model' in body) updates.model = JSON.stringify(body.model)
  if ('priority' in body) updates.priority = body.priority
  if ('is_active' in body) updates.isActive = body.is_active
  const settingsTouched = 'temperature' in body
    || 'comfy_workflow' in body
    || 'comfy_workflow_name' in body
    || 'comfy_megapixels' in body
  if (settingsTouched) {
    // 与已有 settings 合并，逐项设置或清空
    let settings: Record<string, any> = {}
    try { settings = existing.settings ? JSON.parse(existing.settings) : {} } catch { settings = {} }
    if ('temperature' in body) {
      let temperature: number | null
      try {
        temperature = normalizeTemperature(body.temperature)
      } catch {
        return badRequest(c, 'temperature 须为 0 到 2 之间的数字')
      }
      if (temperature === null) delete settings.temperature
      else settings.temperature = temperature
    }
    try {
      applyComfySettings(body, settings)
    } catch (err: any) {
      return badRequest(c, err.message || 'ComfyUI 工作流配置无效')
    }
    updates.settings = Object.keys(settings).length ? JSON.stringify(settings) : null
  }

  await db.update(schema.aiServiceConfigs).set(updates).where(eq(schema.aiServiceConfigs.id, id))
  return success(c)
})

// DELETE /ai-configs/:id
app.delete('/:id', async (c) => {
  const id = Number(c.req.param('id'))
  await db.delete(schema.aiServiceConfigs).where(eq(schema.aiServiceConfigs.id, id))
  return success(c)
})

// GET /ai-providers
export const aiProviders = new Hono()
aiProviders.get('/', async (c) => {
  const rows = await db.select().from(schema.aiServiceProviders)
  const parsed = rows.map(r => ({
    ...toSnakeCase(r),
    preset_models: r.presetModels ? JSON.parse(r.presetModels) : [],
  }))
  return success(c, parsed)
})

export default app
