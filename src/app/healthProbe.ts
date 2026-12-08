export type HealthTransition = { up: boolean; previous: boolean | null };

export class HealthState {
  up: boolean | null = null;

  note(up: boolean): HealthTransition | null {
    const previous = this.up;
    this.up = up;
    return previous === up ? null : { up, previous };
  }
}

type HealthProbeOptions = {
  check: () => Promise<unknown>;
  intervalMs: number;
  onResult: (up: boolean) => void;
};

export function startHealthProbe(options: HealthProbeOptions): () => void {
  let running = false;
  let stopped = false;
  const report = (up: boolean) => {
    if (stopped) return;
    try {
      options.onResult(up);
    } catch {
      return;
    }
  };
  const run = async () => {
    if (running || stopped) return;
    running = true;
    try {
      await options.check();
      report(true);
    } catch {
      report(false);
    } finally {
      running = false;
    }
  };

  const handle = setInterval(() => {
    void run();
  }, Math.max(1_000, options.intervalMs));
  handle.unref?.();
  void run();

  return () => {
    stopped = true;
    clearInterval(handle);
  };
}
