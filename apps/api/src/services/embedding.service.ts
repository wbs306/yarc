import { config } from '../lib/config.js'
import { AppError } from '../lib/errors.js'
import { llamaCppServiceManager } from '../lib/model-service-manager.js'

type EmbeddingConfig = Pick<typeof config, 'embeddingApiUrl' | 'embeddingModel' | 'embeddingDimensions'>

interface EmbeddingItem {
  embedding?: unknown
  index?: unknown
}

function embeddingError(message: string) {
  return new AppError('EMBEDDING_ERROR', message, 502)
}

function outputDimensions(actual: number, requested: number): number {
  if (actual === 0) throw embeddingError('No embedding returned')
  if (requested > 0 && actual < requested) {
    throw embeddingError(`Embedding dimension mismatch: expected ${requested}, got ${actual}`)
  }
  // Some backends ignore dimensions; keep the requested MRL prefix.
  return requested > 0 ? requested : actual
}

function decodeEmbedding(value: unknown, requested: number): number[] {
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'base64')
    if (bytes.length % 4 !== 0 || bytes.toString('base64') !== value) {
      throw embeddingError('Invalid Base64 Float32 embedding')
    }
    const length = outputDimensions(bytes.length / 4, requested)
    const vector = Array.from({ length }, (_, i) => bytes.readFloatLE(i * 4))
    if (!vector.every(Number.isFinite)) throw embeddingError('Invalid embedding vector values')
    return vector
  }

  if (!Array.isArray(value)) throw embeddingError('No embedding returned')
  const vector: unknown[] = value.slice(0, outputDimensions(value.length, requested))
  if (!vector.every((n): n is number => typeof n === 'number' && Number.isFinite(n))) {
    throw embeddingError('Invalid embedding vector values')
  }
  return vector
}

function inInputOrder(items: EmbeddingItem[]): EmbeddingItem[] {
  if (items.every(item => item.index === undefined)) return items
  const ordered = new Array<EmbeddingItem>(items.length)
  for (const item of items) {
    const index = item.index
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= items.length || ordered[index]) {
      throw embeddingError('Invalid embedding response indices')
    }
    ordered[index] = item
  }
  return ordered
}

export class EmbeddingService {
  private preferBase64 = true

  constructor(private readonly settings: EmbeddingConfig = config) {}

  async generate(text: string): Promise<number[]> {
    const [embedding] = await this.request(text)
    return embedding
  }

  async generateBatch(texts: string[]): Promise<number[][]> {
    return texts.length === 0 ? [] : this.request(texts)
  }

  private post(input: string | string[], base64: boolean): Promise<Response> {
    return fetch(this.settings.embeddingApiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: this.settings.embeddingModel,
        input,
        dimensions: this.settings.embeddingDimensions,
        ...(base64 ? { encoding_format: 'base64' } : {}),
      }),
    })
  }

  private request(input: string | string[]): Promise<number[][]> {
    return llamaCppServiceManager.withService(async () => {
      const base64 = this.preferBase64
      let res = await this.post(input, base64)
      if (base64 && (res.status === 400 || res.status === 422)) {
        const reason = await res.text()
        if (/encoding[_ -]format|base64/i.test(reason)) {
          res = await this.post(input, false)
          if (res.ok) this.preferBase64 = false
        }
      }
      if (!res.ok) {
        if (!res.bodyUsed) await res.body?.cancel().catch(() => {})
        throw embeddingError(`Embedding API error: ${res.status}`)
      }

      const payload = await res.json() as { data?: EmbeddingItem[] } | null
      const count = typeof input === 'string' ? 1 : input.length
      const items = payload?.data
      if (!Array.isArray(items) || items.length !== count || items.some(item => !item || typeof item !== 'object')) {
        throw embeddingError(`Expected ${count} embedding result(s)`)
      }
      return inInputOrder(items).map(item => decodeEmbedding(item.embedding, this.settings.embeddingDimensions))
    })
  }
}

export const embeddingService = new EmbeddingService()
