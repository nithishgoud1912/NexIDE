/**
 * Same-file writes run in request order. A failed write does not block a
 * later retry, and different files can save independently.
 */
export function createSerialWrites() {
  const pending = new Map();

  return function enqueue(key, write) {
    const previous = pending.get(key);
    const current = (previous || Promise.resolve()).catch(() => {}).then(write);
    pending.set(key, current);

    const cleanup = () => {
      if (pending.get(key) === current) pending.delete(key);
    };
    current.then(cleanup, cleanup);

    return current;
  };
}
