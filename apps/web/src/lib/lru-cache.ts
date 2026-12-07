// Small insertion-ordered LRU map: reads refresh recency, writes evict the
// least recently used entry once the limit is exceeded.
export class LruCache<K, V> {
  private readonly entries = new Map<K, V>()

  constructor(private readonly limit: number) {}

  get size() {
    return this.entries.size
  }

  get(key: K): V | undefined {
    const value = this.entries.get(key)
    if (value === undefined) return undefined
    this.entries.delete(key)
    this.entries.set(key, value)
    return value
  }

  set(key: K, value: V) {
    this.entries.delete(key)
    this.entries.set(key, value)
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value as K
      this.entries.delete(oldest)
    }
  }

  delete(key: K) {
    return this.entries.delete(key)
  }

  deleteWhere(predicate: (key: K) => boolean) {
    for (const key of Array.from(this.entries.keys())) {
      if (predicate(key)) this.entries.delete(key)
    }
  }
}
