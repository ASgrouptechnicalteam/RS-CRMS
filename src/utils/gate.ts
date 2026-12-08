/**
 * Lets only `max` callers in at a time; the rest wait their turn. Resolves with
 * release(), which is safe to call twice. A caller that aborts while waiting
 * leaves the queue.
 */
export function gate(max: number) {
  let busy = 0;
  const queue: (() => void)[] = [];
  return (signal?: AbortSignal) =>
    new Promise<() => void>((resolve, reject) => {
      const gone = () => new Error('Viewer left');
      if (signal?.aborted) return reject(gone());
      const leave = () => {
        queue.splice(queue.indexOf(enter), 1);
        reject(gone());
      };
      const enter = () => {
        signal?.removeEventListener('abort', leave);
        busy++;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          busy--;
          queue.shift()?.();
        });
      };
      if (busy < max) return enter();
      queue.push(enter);
      signal?.addEventListener('abort', leave, { once: true });
    });
}
