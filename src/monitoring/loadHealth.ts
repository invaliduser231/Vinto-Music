type LoadHealthOptions = {
  onChange: (state: { down: boolean; failed: number; total: number }) => void;
  now?: () => number;
};

const SAMPLE_SIZE = 8;
const FAILURES_TO_ALERT = 6;
const SUCCESSES_TO_RECOVER = 4;
const SAMPLE_MAX_AGE_MS = 60 * 60_000;

export class LoadHealth {
  onChange: LoadHealthOptions['onChange'];
  now: () => number;
  samples: Array<{ at: number; ok: boolean }>;
  down: boolean;

  constructor(options: LoadHealthOptions) {
    this.onChange = options.onChange;
    this.now = options.now ?? Date.now;
    this.samples = [];
    this.down = false;
  }

  record(ok: boolean): void {
    const at = this.now();
    this.samples.push({ at, ok });
    this.samples = this.samples.filter((sample) => at - sample.at <= SAMPLE_MAX_AGE_MS).slice(-SAMPLE_SIZE);
    const failed = this.samples.filter((sample) => !sample.ok).length;
    const total = this.samples.length;

    if (!this.down && failed >= FAILURES_TO_ALERT) {
      this.down = true;
      this.onChange({ down: true, failed, total });
      return;
    }
    const recent = this.samples.slice(-SUCCESSES_TO_RECOVER);
    if (this.down && recent.length === SUCCESSES_TO_RECOVER && recent.every((sample) => sample.ok)) {
      this.down = false;
      this.samples = [];
      this.onChange({ down: false, failed: 0, total: SUCCESSES_TO_RECOVER });
    }
  }
}
