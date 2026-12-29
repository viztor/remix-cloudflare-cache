// Keep concurrency tests independent of wall-clock sleeps.
export function createGate() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => {
    resolve = release;
  });
  return { promise, resolve };
}
