import { cp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { config } from '../lib/config.js'
import { AppError } from '../lib/errors.js'
import { mineruServiceManager } from '../lib/model-service-manager.js'

const execFileAsync = promisify(execFile)

interface MinerUParseResult {
  text: string
  pages: Array<{
    page: number
    text: string
    images: string[]
  }>
  metadata?: Record<string, unknown>
}

type MinerUProvider = 'local' | 'cloud'

type MinerUSettings = Pick<
  typeof config,
  | 'papersDir'
  | 'mineruProvider'
  | 'mineruApiUrl'
  | 'mineruApiToken'
  | 'mineruCloudApiUrl'
  | 'mineruCloudModelVersion'
  | 'mineruCloudTimeoutMs'
>

export interface MinerUServiceOptions {
  settings?: MinerUSettings
  /** Lease wrapper; defaults to the shared MinerU model service manager. */
  withService?: <T>(operation: () => Promise<T>) => Promise<T>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  cloudPollIntervalMs?: number
  cloudMaxPollIntervalMs?: number
}

interface ZipResultInfo {
  provider: MinerUProvider
  backend: string
  status: string
  taskId?: string
  statusUrl?: string
  resultUrl?: string
  contentType?: string
}

type JsonRecord = Record<string, unknown>

// Documented limits of the MinerU precision API (https://mineru.net/apiManage/docs).
const CLOUD_MAX_FILE_BYTES = 200 * 1024 * 1024
const CLOUD_REQUEST_TIMEOUT_MS = 60_000
const CLOUD_TRANSFER_TIMEOUT_MS = 10 * 60_000
const CLOUD_MAX_TRANSIENT_FAILURES = 3
const DEFAULT_CLOUD_TIMEOUT_MS = 30 * 60_000

const isRecord = (value: unknown): value is JsonRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const asText = (value: unknown) =>
  typeof value === 'string' ? value : typeof value === 'number' ? String(value) : ''

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))

class MinerUCloudError extends AppError {
  readonly retryable: boolean

  constructor(message: string, options: { retryable?: boolean; status?: number; code?: string } = {}) {
    super(options.code || 'MINERU_ERROR', message, options.status || 502)
    this.retryable = options.retryable === true
  }
}

/**
 * Map MinerU output files to the stable names used under mineru/artifacts/.
 * The self-hosted API already emits paper.md / paper_*.json for "paper.pdf";
 * the cloud ZIP uses full.md, <uuid>_content_list*.json and layout.json (the
 * middle JSON). Returns null for files YARC does not keep.
 */
function canonicalArtifactName(name: string, mainMarkdown: string | undefined): string | null {
  if (name === mainMarkdown) return 'paper.md'
  if (/_origin\.pdf$/i.test(name) || /_model\.json$/i.test(name)) return null
  if (/content_list_v2\.json$/i.test(name)) return 'paper_content_list_v2.json'
  if (/content_list\.json$/i.test(name)) return 'paper_content_list.json'
  if (/middle\.json$/i.test(name) || name === 'layout.json') return 'paper_middle.json'
  return name
}

const firstResultPayload = (data: any) => {
  if (Array.isArray(data?.results)) return data.results[0] || data
  if (data?.results && typeof data.results === 'object') {
    const first = Object.values(data.results)[0]
    if (first && typeof first === 'object') return first
  }
  return data?.result || data
}

const normalizePages = (data: any): MinerUParseResult['pages'] => {
  const payload = firstResultPayload(data)

  // content_list may be a JSON string (pipeline backend)
  let contentList = payload.content_list
  if (typeof contentList === 'string') {
    try { contentList = JSON.parse(contentList) } catch { contentList = null }
  }

  if (Array.isArray(contentList) && contentList.length > 0) {
    const byPage = new Map<number, string[]>()
    for (const item of contentList) {
      const pageRaw = item.page_idx ?? item.page ?? item.pageNumber
      const page = pageRaw != null ? Number(pageRaw) + 1 : 1
      const text = String(item.text || item.content || item.md || '').trim()
      if (!text) continue
      byPage.set(page, [...(byPage.get(page) || []), text])
    }
    if (byPage.size > 0) {
      return [...byPage.entries()]
        .sort(([a], [b]) => a - b)
        .map(([page, texts]) => ({ page, text: texts.join('\n\n'), images: [] }))
    }
  }

  const dataPages = payload.pages || payload.page_texts ? payload : data
  if (Array.isArray(dataPages.pages)) {
    return dataPages.pages.map((page: any, index: number) => ({
      page: Number(page.page || page.pageNumber || page.page_index || index + 1),
      text: String(page.text || page.content || page.md || ''),
      images: Array.isArray(page.images) ? page.images : [],
    }))
  }

  if (Array.isArray(dataPages.page_texts)) {
    return dataPages.page_texts.map((text: any, index: number) => ({ page: index + 1, text: String(text || ''), images: [] }))
  }

  return []
}

const normalizeText = (data: any, pages: MinerUParseResult['pages']) => {
  const payload = firstResultPayload(data)
  return String(
    payload.md_content ||
    payload.markdown ||
    payload.md ||
    payload.text ||
    payload.full_text ||
    data.text ||
    data.full_text ||
    data.markdown ||
    data.md ||
    pages.map((page) => page.text).join('\n')
  )
}

async function listFilesRecursive(root: string): Promise<string[]> {
  const files: string[] = []
  const visit = async (dir: string) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) await visit(fullPath)
      else if (entry.isFile()) files.push(fullPath)
    }
  }
  await visit(root)
  return files
}

async function readJsonFile(path: string) {
  try {
    return JSON.parse(await readFile(path, 'utf-8'))
  } catch {
    return undefined
  }
}

export class MinerUService {
  private readonly settings: MinerUSettings
  private readonly withService: <T>(operation: () => Promise<T>) => Promise<T>
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number
  private readonly cloudPollIntervalMs: number
  private readonly cloudMaxPollIntervalMs: number

  constructor(options: MinerUServiceOptions = {}) {
    this.settings = options.settings || config
    this.withService = options.withService || ((operation) => mineruServiceManager.withService(operation))
    this.sleep = options.sleep || ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    this.now = options.now || Date.now
    this.cloudPollIntervalMs = options.cloudPollIntervalMs ?? 3_000
    this.cloudMaxPollIntervalMs = options.cloudMaxPollIntervalMs ?? 15_000
  }

  async parsePdf(pdfPath: string, paperId?: string): Promise<MinerUParseResult> {
    // MinerU is the authoritative parser for YARC. Do not fall back to
    // pdftotext: downstream embedding/summary require content_list_v2 and
    // images from MinerU artifacts.
    const outputDir = paperId ? join(this.settings.papersDir, paperId, 'mineru') : undefined
    return this.parse(pdfPath, outputDir)
  }

  async parsePdfToDirectory(pdfPath: string, outputDir: string): Promise<MinerUParseResult> {
    return this.parse(pdfPath, outputDir)
  }

  private async parse(pdfPath: string, outputDir?: string): Promise<MinerUParseResult> {
    const provider = this.resolveProvider()
    if (provider === 'local') {
      return this.withService(() => this.parseWithLocalApi(pdfPath, outputDir))
    }

    // Validate before taking a lease or spending cloud quota.
    const token = this.settings.mineruApiToken.trim()
    if (!token) {
      throw new AppError('MINERU_CONFIG_ERROR', 'MINERU_API_TOKEN is required when MINERU_PROVIDER=cloud', 500)
    }
    if (!outputDir) {
      throw new AppError('MINERU_ERROR', 'MinerU cloud parsing requires an output directory for artifact persistence', 500)
    }
    return this.withService(() => this.parseWithCloudApi(pdfPath, outputDir, token))
  }

  private resolveProvider(): MinerUProvider {
    const provider = this.settings.mineruProvider
    if (provider === 'local' || provider === 'cloud') return provider
    throw new AppError('MINERU_CONFIG_ERROR', `Unsupported MINERU_PROVIDER "${provider}"; expected "local" or "cloud"`, 500)
  }

  private async parseWithLocalApi(pdfPath: string, outputDir?: string): Promise<MinerUParseResult> {
    const formData = new FormData()
    const fileBuffer = await readFile(pdfPath)
    formData.append('files', new Blob([fileBuffer], { type: 'application/pdf' }), 'paper.pdf')
    formData.append('backend', 'pipeline')
    formData.append('lang_list', 'en')
    formData.append('parse_method', 'auto')
    formData.append('formula_enable', 'true')
    formData.append('table_enable', 'true')
    formData.append('return_md', 'true')
    formData.append('return_content_list', 'true')
    formData.append('return_middle_json', 'true')
    formData.append('return_images', 'true')
    formData.append('response_format_zip', 'true')
    formData.append('return_original_file', 'false')

    const res = await fetch(`${this.settings.mineruApiUrl}/file_parse`, {
      method: 'POST',
      body: formData,
    })

    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new AppError('MINERU_ERROR', `MinerU API error: ${res.status} ${body.slice(0, 500)}`, 502)
    }

    const contentType = res.headers.get('content-type') || ''
    const data = contentType.includes('application/zip') || contentType.includes('application/octet-stream')
      ? await this.persistZipResult(outputDir, Buffer.from(await res.arrayBuffer()), {
        provider: 'local',
        backend: 'pipeline',
        status: res.headers.get('x-mineru-task-status') || 'completed',
        taskId: res.headers.get('x-mineru-task-id') || undefined,
        statusUrl: res.headers.get('x-mineru-task-status-url') || undefined,
        resultUrl: res.headers.get('x-mineru-task-result-url') || undefined,
        contentType: contentType || undefined,
      })
      : await res.json()

    return this.buildParseResult(data, outputDir, 'local')
  }

  /**
   * MinerU precision API (v4): request a signed upload URL, PUT the PDF,
   * poll the batch until it is done, then download the result ZIP.
   */
  private async parseWithCloudApi(pdfPath: string, outputDir: string, token: string): Promise<MinerUParseResult> {
    const startedAt = this.now()
    const fileBuffer = await readFile(pdfPath)
    if (fileBuffer.length > CLOUD_MAX_FILE_BYTES) {
      throw new AppError('MINERU_FILE_TOO_LARGE', `PDF exceeds the MinerU cloud limit of ${CLOUD_MAX_FILE_BYTES / 1024 / 1024}MB`, 413)
    }

    const baseUrl = this.settings.mineruCloudApiUrl.replace(/\/+$/, '')
    const modelVersion = this.settings.mineruCloudModelVersion
    const dataId = `yarc-${randomUUID()}`
    const batch = await this.cloudRequest(`${baseUrl}/file-urls/batch`, token, {
      files: [{ name: 'paper.pdf', data_id: dataId }],
      model_version: modelVersion,
      language: 'en',
      enable_formula: true,
      enable_table: true,
    })
    const batchId = isRecord(batch) ? asText(batch.batch_id) : ''
    const uploadUrl = isRecord(batch) && Array.isArray(batch.file_urls) ? asText(batch.file_urls[0]) : ''
    if (!batchId || !uploadUrl) {
      throw new MinerUCloudError('MinerU cloud API returned no batch_id or upload URL')
    }

    // The signed URL is bound to the request without a Content-Type header.
    let uploadRes: Response
    try {
      uploadRes = await fetch(uploadUrl, {
        method: 'PUT',
        body: fileBuffer,
        signal: AbortSignal.timeout(CLOUD_TRANSFER_TIMEOUT_MS),
      })
    } catch (error) {
      throw new MinerUCloudError(`MinerU cloud upload failed: ${errorMessage(error)}`)
    }
    if (!uploadRes.ok) {
      throw new MinerUCloudError(`MinerU cloud upload failed: HTTP ${uploadRes.status}`)
    }

    const statusUrl = `${baseUrl}/extract-results/batch/${encodeURIComponent(batchId)}`
    const zipUrl = await this.waitForCloudResult(statusUrl, token, batchId, dataId, startedAt)
    const zip = await this.downloadCloudResult(zipUrl)
    const data = await this.persistZipResult(outputDir, zip.buffer, {
      provider: 'cloud',
      backend: modelVersion,
      status: 'completed',
      taskId: batchId,
      statusUrl,
      contentType: zip.contentType,
    })

    return this.buildParseResult(data, outputDir, 'cloud')
  }

  private async cloudRequest(url: string, token: string, body?: JsonRecord): Promise<unknown> {
    let res: Response
    try {
      res = await fetch(url, {
        method: body ? 'POST' : 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(CLOUD_REQUEST_TIMEOUT_MS),
      })
    } catch (error) {
      throw new MinerUCloudError(`MinerU cloud request failed: ${errorMessage(error)}`, { retryable: true })
    }

    const text = await res.text().catch(() => '')
    let payload: unknown
    try {
      payload = JSON.parse(text)
    } catch {
      payload = undefined
    }
    const redact = (message: string) => message.split(token).join('***')

    if (!res.ok) {
      const detail = isRecord(payload) && asText(payload.msg) ? asText(payload.msg) : text.slice(0, 300)
      throw new MinerUCloudError(redact(`MinerU cloud API error: HTTP ${res.status}${detail ? ` ${detail}` : ''}`), {
        retryable: res.status === 429 || res.status >= 500,
      })
    }
    if (!isRecord(payload)) {
      throw new MinerUCloudError('MinerU cloud API returned a non-JSON response', { retryable: true })
    }
    // The API reports business errors (bad token, quota, invalid params) via
    // a non-zero `code`, sometimes with HTTP 200.
    if (payload.code !== 0 && payload.code !== '0') {
      const traceId = asText(payload.trace_id)
      throw new MinerUCloudError(redact(
        `MinerU cloud API error (${asText(payload.code) || 'unknown'}): ${asText(payload.msg) || 'unknown error'}${traceId ? ` [trace_id ${traceId}]` : ''}`,
      ))
    }
    return payload.data
  }

  private async waitForCloudResult(statusUrl: string, token: string, batchId: string, dataId: string, startedAt: number): Promise<string> {
    const timeoutMs = Number.isFinite(this.settings.mineruCloudTimeoutMs) && this.settings.mineruCloudTimeoutMs > 0
      ? this.settings.mineruCloudTimeoutMs
      : DEFAULT_CLOUD_TIMEOUT_MS
    const deadline = startedAt + timeoutMs
    let interval = this.cloudPollIntervalMs
    let transientFailures = 0
    let lastState = 'submitted'

    for (;;) {
      try {
        const data = await this.cloudRequest(statusUrl, token)
        transientFailures = 0
        const results = isRecord(data) && Array.isArray(data.extract_result) ? data.extract_result.filter(isRecord) : []
        const item = results.find((entry) => entry.data_id === dataId) || results[0]
        const state = item ? asText(item.state) : ''
        lastState = state || 'unknown'

        if (item && state === 'done') {
          const zipUrl = asText(item.full_zip_url)
          if (!zipUrl) throw new MinerUCloudError('MinerU cloud result is missing full_zip_url')
          return zipUrl
        }
        if (item && state === 'failed') {
          const code = asText(item.err_code)
          throw new MinerUCloudError(`MinerU cloud parsing failed${code ? ` (${code})` : ''}: ${asText(item.err_msg) || 'unknown error'}`)
        }
      } catch (error) {
        const retryable = error instanceof MinerUCloudError && error.retryable
        if (!retryable || ++transientFailures > CLOUD_MAX_TRANSIENT_FAILURES) throw error
      }

      const remaining = deadline - this.now()
      if (remaining <= 0) {
        throw new MinerUCloudError(
          `MinerU cloud parsing timed out after ${Math.round(timeoutMs / 1000)}s (batch ${batchId}, last state: ${lastState})`,
          { code: 'MINERU_TIMEOUT', status: 504 },
        )
      }
      await this.sleep(Math.min(interval, remaining))
      interval = Math.min(Math.ceil(interval * 1.5), this.cloudMaxPollIntervalMs)
    }
  }

  private async downloadCloudResult(zipUrl: string): Promise<{ buffer: Buffer; contentType?: string }> {
    // The result is already paid for; retry transient download failures
    // instead of forcing a full re-parse.
    for (let attempt = 1; ; attempt++) {
      let error: MinerUCloudError
      try {
        const res = await fetch(zipUrl, { signal: AbortSignal.timeout(CLOUD_TRANSFER_TIMEOUT_MS) })
        if (res.ok) {
          return { buffer: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') || undefined }
        }
        error = new MinerUCloudError(`MinerU cloud result download failed: HTTP ${res.status}`, {
          retryable: res.status === 429 || res.status >= 500,
        })
      } catch (cause) {
        error = new MinerUCloudError(`MinerU cloud result download failed: ${errorMessage(cause)}`, { retryable: true })
      }
      if (!error.retryable || attempt >= CLOUD_MAX_TRANSIENT_FAILURES) throw error
      await this.sleep(this.cloudPollIntervalMs * attempt)
    }
  }

  private async buildParseResult(data: any, outputDir: string | undefined, provider: MinerUProvider): Promise<MinerUParseResult> {
    // Check if MinerU returned a failed status
    if (data.status === 'failed') {
      throw new Error(data.error || 'MinerU returned failed status')
    }

    let pages = normalizePages(data)
    const resultPath = outputDir ? await this.persistRawResult(outputDir, data) : undefined

    // Fallback: if no pages extracted but text exists, use full text as single page
    const fullText = normalizeText(data, pages)
    if (pages.length === 0 && fullText.trim()) {
      pages = [{ page: 1, text: fullText, images: [] }]
    }

    return {
      text: fullText,
      pages,
      metadata: {
        ...(data.metadata || {}),
        mineru: {
          resultPath,
          source: 'mineru',
          provider,
          backend: typeof data.backend === 'string' ? data.backend : undefined,
          parsedAt: new Date().toISOString(),
        },
      },
    }
  }

  private async persistZipResult(outputDir: string | undefined, buffer: Buffer, info: ZipResultInfo) {
    if (!outputDir) {
      throw new Error('ZIP MinerU response requires an output directory for artifact persistence')
    }

    const dir = outputDir
    const artifactDir = join(dir, 'artifacts')
    const extractDir = join(dir, '.mineru-extract')
    await rm(dir, { recursive: true, force: true })
    await mkdir(extractDir, { recursive: true })

    // The self-hosted ZIP nests outputs under <input-name>/<parse-method>/
    // (for example paper/auto/paper.md); the cloud ZIP keeps them at the root.
    // Do not rely on either layout: extract to a temporary directory, find the
    // directory containing the main markdown, then canonicalize its contents
    // into mineru/artifacts/.
    const zipPath = join(dir, '.mineru-result.tmp.zip')
    await writeFile(zipPath, buffer)
    await execFileAsync('unzip', ['-q', '-o', zipPath, '-d', extractDir], { timeout: 120_000 })
    await rm(zipPath, { force: true })

    const extractedFiles = await listFilesRecursive(extractDir)
    const extractedMdPath = extractedFiles.find((file) => file.endsWith('.md'))
    const sourceDir = extractedMdPath ? dirname(extractedMdPath) : extractDir
    await this.moveCanonicalArtifacts(sourceDir, artifactDir, extractedMdPath ? basename(extractedMdPath) : undefined)
    await rm(extractDir, { recursive: true, force: true })

    const files = await listFilesRecursive(artifactDir)
    const mdPath = files.find((file) => file.endsWith('.md'))
    const contentListPath = files.find((file) => /content_list\.json$/.test(file) && !/content_list_v2\.json$/.test(file))
    const contentListV2Path = files.find((file) => /content_list_v2\.json$/.test(file))
    const middleJsonPath = files.find((file) => /middle\.json$/.test(file))
    const imageFiles = files.filter((file) => /\.(png|jpe?g|webp|gif|bmp)$/i.test(file))

    const mdContent = mdPath ? await readFile(mdPath, 'utf-8') : ''
    const contentList = contentListPath ? await readJsonFile(contentListPath) : undefined
    const contentListV2 = contentListV2Path ? await readJsonFile(contentListV2Path) : undefined
    const middleJson = middleJsonPath ? await readJsonFile(middleJsonPath) : undefined
    const resultKey = mdPath ? basename(mdPath).replace(/\.md$/i, '') : 'result'

    return {
      task_id: info.taskId,
      status: info.status,
      provider: info.provider,
      backend: info.backend,
      status_url: info.statusUrl,
      result_url: info.resultUrl,
      content_type: info.contentType,
      artifact_dir: artifactDir,
      results: {
        [resultKey]: {
          md_content: mdContent,
          content_list: contentList,
          content_list_v2: contentListV2,
          middle_json: middleJson,
          markdown_path: mdPath,
          content_list_path: contentListPath,
          content_list_v2_path: contentListV2Path,
          middle_json_path: middleJsonPath,
          images_dir: imageFiles.length ? dirname(imageFiles[0]) : undefined,
          image_files: imageFiles.map((file) => file.slice(artifactDir.length + 1)),
        },
      },
    }
  }

  /** Move extracted outputs into artifactDir using canonical file names. */
  private async moveCanonicalArtifacts(sourceDir: string, artifactDir: string, mainMarkdown: string | undefined) {
    await mkdir(artifactDir, { recursive: true })
    const used = new Set<string>()
    const entries = await readdir(sourceDir, { withFileTypes: true })
    for (const entry of entries) {
      const from = join(sourceDir, entry.name)
      if (entry.isDirectory()) {
        // Subdirectories (images/) keep their names so relative links in the
        // markdown and content lists stay valid.
        await cp(from, join(artifactDir, entry.name), { recursive: true, force: true })
        used.add(entry.name)
        continue
      }
      if (!entry.isFile()) continue
      const canonical = canonicalArtifactName(entry.name, mainMarkdown)
      if (!canonical) continue
      const target = used.has(canonical) ? entry.name : canonical
      if (used.has(target)) continue
      used.add(target)
      await rename(from, join(artifactDir, target))
    }
  }

  private async persistRawResult(outputDir: string, data: unknown) {
    await mkdir(outputDir, { recursive: true })
    const resultPath = join(outputDir, 'result.json')
    await writeFile(resultPath, JSON.stringify(data, null, 2))
    return resultPath
  }
}

export const mineruService = new MinerUService()
