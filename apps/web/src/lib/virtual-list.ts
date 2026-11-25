// Prefix offsets include the trailing gap of each measured row. Binary search
// keeps scrolling independent of the total number of items in a library.
export function itemOffsets(keys: readonly string[], heights: ReadonlyMap<string, number>, estimate: number): number[] {
  const offsets = [0]
  for (const key of keys) offsets.push(offsets[offsets.length - 1] + (heights.get(key) ?? estimate))
  return offsets
}

export function visibleRange(offsets: readonly number[], scrollTop: number, viewport: number, overscan = 400) {
  const count = Math.max(0, offsets.length - 1)
  const lowerBound = (position: number) => {
    let low = 0
    let high = count
    while (low < high) {
      const mid = (low + high) >>> 1
      if (offsets[mid + 1] <= position) low = mid + 1
      else high = mid
    }
    return low
  }
  const start = lowerBound(Math.max(0, scrollTop - overscan))
  const end = Math.min(count, lowerBound(scrollTop + viewport + overscan) + 1)
  return { start, end, before: offsets[start], after: offsets[count] - offsets[end] }
}
