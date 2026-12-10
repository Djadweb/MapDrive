// Byte-capped LRU cache with pin support (08 section 3.1/3.5). Capacity is
// accounted in payload bytes supplied by the caller (exact for typed arrays).
// Pinned entries (tiles needed by currently desired cells) are evicted last;
// if pins alone exceed the cap the cache may exceed it until unpinned —
// callers surface that via `totalBytes` in debug stats.

export class ByteLruCache<V> {
  private map = new Map<string, { value: V; bytes: number }>();
  private pins = new Set<string>();
  private total = 0;

  private cap: number;

  constructor(capBytes: number) {
    this.cap = capBytes;
  }

  get size(): number {
    return this.map.size;
  }

  get totalBytes(): number {
    return this.total;
  }

  get capBytes(): number {
    return this.cap;
  }

  setCapBytes(capBytes: number) {
    this.cap = Math.max(0, capBytes);
    this.evict();
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  get(key: string): V | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    // Refresh recency.
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  set(key: string, value: V, bytes: number): void {
    const prev = this.map.get(key);
    if (prev) {
      this.total -= prev.bytes;
      this.map.delete(key);
    }
    this.map.set(key, { value, bytes });
    this.total += bytes;
    this.evict();
  }

  delete(key: string): boolean {
    const hit = this.map.get(key);
    if (!hit) return false;
    this.map.delete(key);
    this.total -= hit.bytes;
    return true;
  }

  pin(key: string) {
    this.pins.add(key);
  }

  unpin(key: string) {
    this.pins.delete(key);
  }

  /** Replace the pin set wholesale (coordinator publishes desired tiles). */
  setPins(keys: Iterable<string>) {
    this.pins = new Set(keys);
    this.evict();
  }

  clear() {
    this.map.clear();
    this.total = 0;
  }

  keys(): string[] {
    return [...this.map.keys()];
  }

  private evict() {
    while (this.total > this.cap && this.map.size > 0) {
      let evicted = false;
      for (const [key, entry] of this.map) {
        if (this.pins.has(key)) continue; // pinned entries are evicted last
        this.map.delete(key);
        this.total -= entry.bytes;
        evicted = true;
        break;
      }
      if (!evicted) break; // everything left is pinned: allow overage
    }
  }
}
