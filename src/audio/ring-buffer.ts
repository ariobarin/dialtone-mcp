/**
 * Fixed-capacity circular byte buffer that keeps the most recent audio.
 * Storage is allocated once, and `push` never allocates.
 */
export class AudioRingBuffer {
  private readonly storage: Uint8Array;
  private writeIndex = 0;
  private storedBytes = 0;

  constructor(capacityBytes: number) {
    if (!Number.isInteger(capacityBytes) || capacityBytes <= 0) {
      throw new RangeError(`Ring buffer capacity must be a positive integer, received ${capacityBytes}.`);
    }
    this.storage = new Uint8Array(capacityBytes);
  }

  /** Number of bytes currently stored, up to the capacity. */
  get length(): number {
    return this.storedBytes;
  }

  /** Append bytes, overwriting the oldest ones when full. */
  push(chunk: Uint8Array): void {
    const capacity = this.storage.length;
    const size = chunk.length;
    if (this.writeIndex + size <= capacity) {
      this.storage.set(chunk, this.writeIndex);
      this.writeIndex = (this.writeIndex + size) % capacity;
    } else {
      let index = this.writeIndex;
      for (let i = Math.max(0, size - capacity); i < size; i++) {
        this.storage[index] = chunk[i]!;
        index = index + 1 === capacity ? 0 : index + 1;
      }
      this.writeIndex = index;
    }
    this.storedBytes = Math.min(capacity, this.storedBytes + size);
  }

  /** Copy the stored bytes in chronological order, oldest first. */
  snapshot(): Uint8Array {
    if (this.storedBytes < this.storage.length) {
      return this.storage.slice(0, this.storedBytes);
    }
    const out = new Uint8Array(this.storage.length);
    out.set(this.storage.subarray(this.writeIndex), 0);
    out.set(this.storage.subarray(0, this.writeIndex), this.storage.length - this.writeIndex);
    return out;
  }

  clear(): void {
    this.writeIndex = 0;
    this.storedBytes = 0;
  }
}
