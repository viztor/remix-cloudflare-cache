/**
 * Keep every active request's flight for a key. A single slot per key loses
 * the first request's promise when another Worker I/O context interleaves.
 * Entries exist only until the operation settles, including on rejection.
 */
export class RequestFlights<T> {
  private readonly pending = new Map<
    string,
    Map<object | string | null, Promise<T>>
  >();

  get(key: string, token: object | string | null): Promise<T> | undefined {
    return this.pending.get(key)?.get(token);
  }

  track<R extends T>(
    key: string,
    token: object | string | null,
    promise: Promise<R>
  ): Promise<R> {
    let group = this.pending.get(key);
    if (!group) {
      group = new Map();
      this.pending.set(key, group);
    }
    group.set(token, promise);
    const release = () => {
      if (group.get(token) !== promise) return;
      group.delete(token);
      if (!group.size && this.pending.get(key) === group)
        this.pending.delete(key);
    };
    void promise.then(release, release);
    return promise;
  }

  delete(key: string): void {
    this.pending.delete(key);
  }

  clear(): void {
    this.pending.clear();
  }
}
