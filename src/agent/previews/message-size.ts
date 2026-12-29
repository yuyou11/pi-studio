// Bounded structural size estimate for worker IPC replies; stops counting once `limit` is passed
// so a hostile reply never forces a second full serialization/copy on the host.

export function estimateMessageBytes(value: unknown, limit: number): number {
  let total = 0;
  const seen = new Set<object>();

  function walk(current: unknown): boolean {
    if (total > limit) return false;
    if (current === null || current === undefined) {
      total += 4;
      return total <= limit;
    }
    const type = typeof current;
    if (type === 'string') {
      total += Buffer.byteLength(current as string, 'utf8') + 2;
      return total <= limit;
    }
    if (type === 'number' || type === 'bigint') {
      total += String(current).length;
      return total <= limit;
    }
    if (type === 'boolean') {
      total += 5;
      return total <= limit;
    }
    if (type !== 'object') {
      total += 8;
      return total <= limit;
    }
    const object = current as object;
    if (object instanceof Uint8Array) {
      total += object.byteLength + 8;
      return total <= limit;
    }
    if (seen.has(object)) {
      total += 4;
      return total <= limit;
    }
    seen.add(object);
    if (Array.isArray(object)) {
      total += 2;
      for (const item of object) if (!walk(item)) return false;
      total += 1;
      return total <= limit;
    }
    total += 2;
    for (const [key, child] of Object.entries(object as Record<string, unknown>)) {
      total += Buffer.byteLength(key, 'utf8') + 4;
      if (total > limit) return false;
      if (!walk(child)) return false;
    }
    total += 1;
    return total <= limit;
  }

  walk(value);
  return total;
}
