import assert from 'node:assert/strict'
import test from 'node:test'
import { EmbeddingService } from './embedding.service.js'

const settings = {
  embeddingApiUrl: 'http://localhost:15263/v1/embeddings',
  embeddingModel: 'test-embedding',
  embeddingDimensions: 2,
}

function base64(values: number[]): string {
  const bytes = Buffer.alloc(values.length * 4)
  values.forEach((value, i) => bytes.writeFloatLE(value, i * 4))
  return bytes.toString('base64')
}

test('requests Base64 and decodes the Float32 MRL prefix', async t => {
  const service = new EmbeddingService(settings)
  const fetchMock = t.mock.method(globalThis, 'fetch', async (...[url, options]: Parameters<typeof fetch>) => {
    assert.equal(url, settings.embeddingApiUrl)
    assert.equal(options?.method, 'POST')
    assert.deepEqual(JSON.parse(String(options?.body)), {
      model: settings.embeddingModel,
      input: 'example query',
      dimensions: 2,
      encoding_format: 'base64',
    })
    return Response.json({ data: [{ index: 0, embedding: base64([1.25, -2.5, 8]) }] })
  })

  assert.deepEqual(await service.generate('example query'), [1.25, -2.5])
  assert.equal(fetchMock.mock.callCount(), 1)
})

test('accepts float arrays and returns a batch in the original input order', async t => {
  const service = new EmbeddingService(settings)
  t.mock.method(globalThis, 'fetch', async (...[, options]: Parameters<typeof fetch>) => {
    assert.deepEqual(JSON.parse(String(options?.body)).input, ['first', 'second'])
    return Response.json({ data: [
      { index: 1, embedding: [3, 4, 5] },
      { index: 0, embedding: base64([1, 2, 3]) },
    ] })
  })

  assert.deepEqual(await service.generateBatch(['first', 'second']), [[1, 2], [3, 4]])
})

test('retries without the encoding parameter when a legacy provider rejects it', async t => {
  const service = new EmbeddingService(settings)
  const requests: Array<string | undefined> = []
  t.mock.method(globalThis, 'fetch', async (...[, options]: Parameters<typeof fetch>) => {
    const { encoding_format } = JSON.parse(String(options?.body))
    requests.push(encoding_format)
    if (encoding_format) {
      return Response.json({ error: { message: 'Unsupported parameter: encoding_format' } }, { status: 422 })
    }
    return Response.json({ data: [{ embedding: [1, 2] }] })
  })

  assert.deepEqual(await service.generate('first'), [1, 2])
  assert.deepEqual(await service.generate('second'), [1, 2])
  assert.deepEqual(requests, ['base64', undefined, undefined])
})

test('does not retry or expose unrelated API errors', async t => {
  const service = new EmbeddingService(settings)
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: { message: 'model not found' } }, { status: 400 }),
  )

  await assert.rejects(service.generate('query'), { code: 'EMBEDDING_ERROR', message: 'Embedding API error: 400' })
  assert.equal(fetch.mock.callCount(), 1)
})

test('rejects malformed, non-finite, or undersized vectors', async t => {
  const service = new EmbeddingService(settings)
  const cases = [
    ['!not-base64', /Invalid Base64/],
    [Buffer.from([1, 2, 3]).toString('base64'), /Invalid Base64/],
    [base64([Number.NaN, 1]), /Invalid embedding vector values/],
    [[1, '2'], /Invalid embedding vector values/],
    [base64([1]), /dimension mismatch/],
  ] as const
  let index = 0
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [{ embedding: cases[index++][0] }] }))

  for (const [, message] of cases) await assert.rejects(service.generate('query'), message)
})

test('rejects mismatched batch counts and duplicate indices', async t => {
  const service = new EmbeddingService(settings)
  const item = { index: 0, embedding: [1, 2] }
  const responses = [[item], [item, item]]
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: responses.shift() }))

  await assert.rejects(service.generateBatch(['first', 'second']), /Expected 2 embedding result/)
  await assert.rejects(service.generateBatch(['first', 'second']), /Invalid embedding response indices/)
})
