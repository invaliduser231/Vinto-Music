type LabelValue = string | number | boolean;
type Labels = Record<string, LabelValue>;

interface MetricSample {
  labels: Labels;
  value: number;
}

function sanitizeLabelValue(value: LabelValue) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n');
}

function labelsKey(labels: Labels = {}) {
  const entries = Object.entries(labels).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
}

function formatLabels(labels: Labels = {}) {
  const entries = Object.entries(labels);
  if (!entries.length) return '';
  return `{${entries.map(([k, v]) => `${k}="${sanitizeLabelValue(v)}"`).join(',')}}`;
}

export class CounterMetric {
  name: string;
  help: string;
  type: 'counter';
  samples: Map<string, MetricSample>;

  constructor(name: string, help: string) {
    this.name = name;
    this.help = help;
    this.type = 'counter';
    this.samples = new Map();
  }

  inc(value = 1, labels: Labels = {}) {
    const key = labelsKey(labels);
    const prev = this.samples.get(key) ?? { labels, value: 0 };
    prev.value += value;
    this.samples.set(key, prev);
  }
}

export class GaugeMetric {
  name: string;
  help: string;
  type: 'gauge';
  samples: Map<string, MetricSample>;

  constructor(name: string, help: string) {
    this.name = name;
    this.help = help;
    this.type = 'gauge';
    this.samples = new Map();
  }

  set(value: number, labels: Labels = {}) {
    const key = labelsKey(labels);
    this.samples.set(key, { labels, value });
  }

  inc(value = 1, labels: Labels = {}) {
    const key = labelsKey(labels);
    const prev = this.samples.get(key) ?? { labels, value: 0 };
    prev.value += value;
    this.samples.set(key, prev);
  }

}

interface HistogramSample {
  labels: Labels;
  buckets: number[];
  sum: number;
  count: number;
}

export class HistogramMetric {
  name: string;
  help: string;
  type: 'histogram';
  bounds: number[];
  samples: Map<string, HistogramSample>;

  constructor(name: string, help: string, bounds: number[]) {
    this.name = name;
    this.help = help;
    this.type = 'histogram';
    this.bounds = [...new Set(bounds.filter((bound) => Number.isFinite(bound)))].sort((a, b) => a - b);
    this.samples = new Map();
  }

  observe(value: number, labels: Labels = {}) {
    if (!Number.isFinite(value)) return;
    const key = labelsKey(labels);
    const sample = this.samples.get(key) ?? { labels, buckets: this.bounds.map(() => 0), sum: 0, count: 0 };
    for (let index = 0; index < this.bounds.length; index += 1) {
      if (value <= (this.bounds[index] ?? 0)) sample.buckets[index] = (sample.buckets[index] ?? 0) + 1;
    }
    sample.sum += value;
    sample.count += 1;
    this.samples.set(key, sample);
  }

  render(lines: string[]) {
    const samples = this.samples.size
      ? [...this.samples.values()]
      : [{ labels: {}, buckets: this.bounds.map(() => 0), sum: 0, count: 0 }];
    for (const sample of samples) {
      this.bounds.forEach((bound, index) => {
        lines.push(`${this.name}_bucket${formatLabels({ ...sample.labels, le: String(bound) })} ${sample.buckets[index] ?? 0}`);
      });
      lines.push(`${this.name}_bucket${formatLabels({ ...sample.labels, le: '+Inf' })} ${sample.count}`);
      lines.push(`${this.name}_sum${formatLabels(sample.labels)} ${sample.sum}`);
      lines.push(`${this.name}_count${formatLabels(sample.labels)} ${sample.count}`);
    }
  }
}

export class MetricsRegistry {
  prefix: string;
  metrics: Map<string, CounterMetric | GaugeMetric | HistogramMetric>;

  constructor(options: { prefix?: string } = {}) {
    this.prefix = options.prefix ?? 'fluxer_bot_';
    this.metrics = new Map();
  }

  counter(name: string, help: string): CounterMetric {
    const full = `${this.prefix}${name}`;
    const existing = this.metrics.get(full);
    if (existing instanceof CounterMetric) return existing;
    const metric = new CounterMetric(full, help);
    this.metrics.set(full, metric);
    return metric;
  }

  gauge(name: string, help: string): GaugeMetric {
    const full = `${this.prefix}${name}`;
    const existing = this.metrics.get(full);
    if (existing instanceof GaugeMetric) return existing;
    const metric = new GaugeMetric(full, help);
    this.metrics.set(full, metric);
    return metric;
  }

  histogram(name: string, help: string, bounds: number[]): HistogramMetric {
    const full = `${this.prefix}${name}`;
    const existing = this.metrics.get(full);
    if (existing instanceof HistogramMetric) return existing;
    const metric = new HistogramMetric(full, help, bounds);
    this.metrics.set(full, metric);
    return metric;
  }

  renderPrometheus(): string {
    const lines: string[] = [];
    for (const metric of this.metrics.values()) {
      lines.push(`# HELP ${metric.name} ${metric.help}`);
      lines.push(`# TYPE ${metric.name} ${metric.type}`);

      if (metric instanceof HistogramMetric) {
        metric.render(lines);
        continue;
      }

      if (metric.samples.size === 0) {
        lines.push(`${metric.name} 0`);
        continue;
      }

      for (const sample of metric.samples.values()) {
        lines.push(`${metric.name}${formatLabels(sample.labels)} ${sample.value}`);
      }
    }
    return `${lines.join('\n')}\n`;
  }
}




