/** Stopping a turn: Ctrl+C in the terminal or Stop in the web UI aborts a signal with Interrupted. */

export class Interrupted extends Error {
  constructor() {
    super("interrupted");
    this.name = "Interrupted";
  }
}

export function interrupt(controller: AbortController): void {
  if (!controller.signal.aborted) controller.abort(new Interrupted());
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Interrupted();
}

export function isInterrupt(error: unknown): boolean {
  return error instanceof Interrupted;
}

/** Wait ms milliseconds, or reject as soon as signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Interrupted());
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener("abort", stop);
      resolve();
    }
    function stop() {
      clearTimeout(timer);
      reject(signal?.reason ?? new Interrupted());
    }
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/** Block the thread for ms milliseconds (for short waits inside synchronous code). */
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
