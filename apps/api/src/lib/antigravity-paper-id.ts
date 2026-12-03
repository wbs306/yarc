export type AntigravityExternalSource = 'ieee' | 'semantic_scholar'

export function isAntigravityLookupId(source: AntigravityExternalSource, id: string) {
  if (id.length > 240) return false
  return source === 'ieee' ? /^\d{4,20}$/.test(id)
    : /^(?:[a-f0-9]{40}|DOI:10\.\d{4,9}\/\S+|ARXIV:[a-z.\d/-]+)$/i.test(id)
}
