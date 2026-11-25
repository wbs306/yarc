// Cache only a successful server validation, in memory and for a short time.
// API authorization remains server-side; a storage flag alone never logs in.
export function createSessionCheck(validate: () => Promise<boolean>, now = Date.now, ttl = 30_000) {
  let validUntil = 0
  let pending: Promise<boolean> | null = null
  return (force = false): Promise<boolean> => {
    if (!force && now() < validUntil) return Promise.resolve(true)
    if (pending) return pending
    pending = validate().catch(() => false).then(valid => {
      validUntil = valid ? now() + ttl : 0
      return valid
    }).finally(() => { pending = null })
    return pending
  }
}
