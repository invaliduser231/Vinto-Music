'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CaretDown, CaretUp } from '@phosphor-icons/react';

export const SERIES_COLORS = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];
export const BRAND = '#ff2d78';
export const UP_COLOR = '#338ced';
export const DOWN_COLOR = '#eb6263';

export type Series = { key: string; label: string; color: string };
export type Point = Record<string, string | number | null | undefined>;

const PAD = { top: 12, right: 16, bottom: 26, left: 48 };

export function formatNumber(value: unknown, digits = 0): string {
  const number = Number(value);
  if (!Number.isFinite(number)) return '-';
  return number.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: 0 });
}

export function formatCompact(value: number): string {
  if (Math.abs(value) >= 1_000_000) return `${formatNumber(value / 1_000_000, 1)}M`;
  if (Math.abs(value) >= 10_000) return `${formatNumber(value / 1_000, 0)}K`;
  return formatNumber(value, value % 1 ? 1 : 0);
}

function niceStep(range: number, ticks: number): number {
  const raw = range / Math.max(1, ticks);
  const magnitude = 10 ** Math.floor(Math.log10(raw || 1));
  const residual = raw / magnitude;
  const step = residual >= 5 ? 10 : residual >= 2 ? 5 : residual >= 1 ? 2 : 1;
  return step * magnitude;
}

export function niceTicks(min: number, max: number, count = 4): number[] {
  if (min === max) max = min + 1;
  const step = niceStep(max - min, count);
  const start = Math.floor(min / step) * step;
  const ticks: number[] = [];
  for (let value = start; value <= max + step * 0.5; value += step) ticks.push(Math.round(value * 1e6) / 1e6);
  return ticks;
}

function useWidth(): [React.RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(600);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver((entries) => {
      const next = Math.floor(entries[0]?.contentRect.width ?? 600);
      if (next > 0) setWidth(next);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

function shortDay(value: unknown): string {
  const raw = String(value ?? '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const date = new Date(`${raw}T00:00:00Z`);
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  }
  const date = new Date(raw);
  if (Number.isFinite(date.getTime())) {
    return date.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  }
  return raw;
}

function Tooltip({ x, y, width, title, rows }: { x: number; y: number; width: number; title: string; rows: Array<{ label: string; value: string; color?: string }> }) {
  const left = x > width - 190 ? x - 182 : x + 12;
  return (
    <div className="admin-tooltip" style={{ left, top: Math.max(0, y) }} role="status">
      <div className="admin-tooltip-title">{title}</div>
      {rows.map((row) => (
        <div className="admin-tooltip-row" key={row.label}>
          {row.color ? <span className="admin-key-line" style={{ background: row.color }} /> : null}
          <strong>{row.value}</strong>
          <span>{row.label}</span>
        </div>
      ))}
    </div>
  );
}

function Legend({ series, kind = 'line' }: { series: Series[]; kind?: 'line' | 'rect' }) {
  if (series.length < 2) return null;
  return (
    <div className="admin-legend">
      {series.map((entry) => (
        <span key={entry.key}>
          <span className={kind === 'line' ? 'admin-key-line' : 'admin-key-rect'} style={{ background: entry.color }} />
          {entry.label}
        </span>
      ))}
    </div>
  );
}

function DataTableToggle({ data, series, xLabel, format }: { data: Point[]; series: Series[]; xLabel: string; format: (value: unknown) => string }) {
  return (
    <details className="admin-data-toggle">
      <summary>Data</summary>
      <div className="admin-table-wrap">
        <table className="admin-table">
          <thead>
            <tr>
              <th>{xLabel}</th>
              {series.map((entry) => <th key={entry.key} className="num">{entry.label}</th>)}
            </tr>
          </thead>
          <tbody>
            {[...data].reverse().map((point, index) => (
              <tr key={`${String(point.x)}-${index}`}>
                <td>{shortDay(point.x)}</td>
                {series.map((entry) => <td key={entry.key} className="num">{format(point[entry.key])}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

export function LineChart({
  data,
  series,
  height = 220,
  format = (value) => formatNumber(value, 1),
  xLabel = 'Day',
  area,
  zero = true,
  empty = 'No data yet',
}: {
  data: Point[];
  series: Series[];
  height?: number;
  format?: (value: unknown) => string;
  xLabel?: string;
  area?: boolean;
  zero?: boolean;
  empty?: string;
}) {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState<number | null>(null);
  const values = data.flatMap((point) => series.map((entry) => point[entry.key])).filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  const hasData = values.length > 0;
  const min = zero ? Math.min(0, ...values) : Math.min(...values);
  const max = zero ? Math.max(1, ...values) : Math.max(...values, min + 1);
  const ticks = niceTicks(min, max);
  const yMin = ticks[0] ?? 0;
  const yMax = ticks[ticks.length - 1] ?? 1;
  const plotW = Math.max(10, width - PAD.left - PAD.right);
  const plotH = height - PAD.top - PAD.bottom;
  const xAt = (index: number) => PAD.left + (data.length <= 1 ? plotW / 2 : (index / (data.length - 1)) * plotW);
  const yAt = (value: number) => PAD.top + plotH - ((value - yMin) / (yMax - yMin || 1)) * plotH;
  const showArea = (area ?? series.length === 1) && zero;

  const paths = useMemo(() => series.map((entry) => {
    let line = '';
    let started = false;
    const segments: Array<Array<[number, number]>> = [];
    let current: Array<[number, number]> = [];
    data.forEach((point, index) => {
      const value = point[entry.key];
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        if (current.length) segments.push(current);
        current = [];
        started = false;
        return;
      }
      const x = xAt(index);
      const y = yAt(value);
      line += `${started ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`;
      started = true;
      current.push([x, y]);
    });
    if (current.length) segments.push(current);
    const fill = segments.map((segment) => {
      const first = segment[0]!;
      const last = segment[segment.length - 1]!;
      return `M${first[0]},${yAt(Math.max(0, yMin))}${segment.map(([x, y]) => `L${x},${y}`).join('')}L${last[0]},${yAt(Math.max(0, yMin))}Z`;
    }).join('');
    return { entry, line, fill };
  }), [data, series, width, height, yMin, yMax]);

  const labelEvery = Math.max(1, Math.ceil(data.length / Math.max(2, Math.floor(plotW / 70))));

  const onMove = (event: React.PointerEvent<SVGRectElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const relative = event.clientX - rect.left;
    const index = data.length <= 1 ? 0 : Math.round((relative / rect.width) * (data.length - 1));
    setHover(Math.min(data.length - 1, Math.max(0, index)));
  };

  const hovered = hover != null ? data[hover] : null;
  return (
    <div className="admin-chart" ref={ref}>
      <Legend series={series} />
      {!hasData ? <div className="admin-empty" style={{ height }}>{empty}</div> : (
        <div className="admin-chart-plot">
          <svg width={width} height={height} role="img" aria-label={series.map((entry) => entry.label).join(', ')}>
            {ticks.map((tick) => (
              <g key={tick}>
                <line x1={PAD.left} x2={width - PAD.right} y1={yAt(tick)} y2={yAt(tick)} className={tick === 0 ? 'admin-axis' : 'admin-grid'} />
                <text x={PAD.left - 8} y={yAt(tick) + 4} textAnchor="end" className="admin-tick">{formatCompact(tick)}</text>
              </g>
            ))}
            {data.map((point, index) => (index % labelEvery === 0 || index === data.length - 1) && (index === data.length - 1 || data.length - 1 - index >= labelEvery * 0.6) ? (
              <text key={`x-${index}`} x={xAt(index)} y={height - 6} textAnchor="middle" className="admin-tick">{shortDay(point.x)}</text>
            ) : null)}
            {showArea ? paths.map(({ entry, fill }) => <path key={`a-${entry.key}`} d={fill} fill={entry.color} opacity={0.1} />) : null}
            {paths.map(({ entry, line }) => (
              <path key={entry.key} d={line} fill="none" stroke={entry.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            ))}
            {hovered ? (
              <g>
                <line x1={xAt(hover!)} x2={xAt(hover!)} y1={PAD.top} y2={PAD.top + plotH} className="admin-crosshair" />
                {series.map((entry) => {
                  const value = hovered[entry.key];
                  if (typeof value !== 'number') return null;
                  return <circle key={entry.key} cx={xAt(hover!)} cy={yAt(value)} r={4} fill={entry.color} stroke="#1a1a1d" strokeWidth={2} />;
                })}
              </g>
            ) : null}
            <rect
              x={PAD.left}
              y={PAD.top}
              width={plotW}
              height={plotH}
              fill="transparent"
              onPointerMove={onMove}
              onPointerLeave={() => setHover(null)}
            />
          </svg>
          {hovered ? (
            <Tooltip
              x={xAt(hover!)}
              y={PAD.top}
              width={width}
              title={shortDay(hovered.x)}
              rows={series.map((entry) => ({ label: entry.label, value: format(hovered[entry.key]), color: entry.color }))}
            />
          ) : null}
        </div>
      )}
      {hasData ? <DataTableToggle data={data} series={series} xLabel={xLabel} format={format} /> : null}
    </div>
  );
}

export function DivergingColumns({
  data,
  up,
  down,
  height = 200,
}: {
  data: Point[];
  up: Series;
  down: Series;
  height?: number;
}) {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState<number | null>(null);
  const maxUp = Math.max(1, ...data.map((point) => Number(point[up.key] ?? 0)));
  const maxDown = Math.max(1, ...data.map((point) => Number(point[down.key] ?? 0)));
  const plotW = Math.max(10, width - PAD.left - PAD.right);
  const plotH = height - PAD.top - PAD.bottom;
  const total = maxUp + maxDown;
  const zero = PAD.top + (maxUp / total) * plotH;
  const scale = plotH / total;
  const band = plotW / Math.max(1, data.length);
  const barW = Math.max(2, Math.min(24, band - 2));
  const labelEvery = Math.max(1, Math.ceil(data.length / Math.max(2, Math.floor(plotW / 70))));
  const hovered = hover != null ? data[hover] : null;
  const column = (x: number, top: number, bottom: number, fill: string, roundTop: boolean) => {
    const h = Math.max(0, bottom - top);
    if (h < 0.5) return null;
    const r = Math.min(4, barW / 2, h);
    const d = roundTop
      ? `M${x},${bottom}V${top + r}Q${x},${top} ${x + r},${top}H${x + barW - r}Q${x + barW},${top} ${x + barW},${top + r}V${bottom}Z`
      : `M${x},${top}V${bottom - r}Q${x},${bottom} ${x + r},${bottom}H${x + barW - r}Q${x + barW},${bottom} ${x + barW},${bottom - r}V${top}Z`;
    return <path d={d} fill={fill} />;
  };
  return (
    <div className="admin-chart" ref={ref}>
      <Legend series={[up, down]} kind="rect" />
      <div className="admin-chart-plot">
        <svg width={width} height={height} role="img" aria-label={`${up.label} and ${down.label}`}>
          <text x={PAD.left - 8} y={PAD.top + 8} textAnchor="end" className="admin-tick">{formatCompact(maxUp)}</text>
          <text x={PAD.left - 8} y={zero + 4} textAnchor="end" className="admin-tick">0</text>
          <text x={PAD.left - 8} y={PAD.top + plotH} textAnchor="end" className="admin-tick">-{formatCompact(maxDown)}</text>
          {data.map((point, index) => {
            const x = PAD.left + index * band + (band - barW) / 2;
            const upValue = Number(point[up.key] ?? 0);
            const downValue = Number(point[down.key] ?? 0);
            return (
              <g key={index} opacity={hover == null || hover === index ? 1 : 0.55}>
                {column(x, zero - upValue * scale, zero - 1, up.color, true)}
                {column(x, zero + 1, zero + downValue * scale, down.color, false)}
                <rect x={PAD.left + index * band} y={PAD.top} width={band} height={plotH} fill="transparent"
                  onPointerEnter={() => setHover(index)} onPointerLeave={() => setHover(null)} />
                {(index % labelEvery === 0 || index === data.length - 1) && (index === data.length - 1 || data.length - 1 - index >= labelEvery * 0.6)
                  ? <text x={x + barW / 2} y={height - 6} textAnchor="middle" className="admin-tick">{shortDay(point.x)}</text>
                  : null}
              </g>
            );
          })}
          <line x1={PAD.left} x2={width - PAD.right} y1={zero} y2={zero} className="admin-axis" />
        </svg>
        {hovered ? (
          <Tooltip
            x={PAD.left + hover! * band + band / 2}
            y={PAD.top}
            width={width}
            title={shortDay(hovered.x)}
            rows={[
              { label: up.label, value: formatNumber(hovered[up.key]), color: up.color },
              { label: down.label, value: formatNumber(hovered[down.key]), color: down.color },
              { label: 'Net', value: formatNumber(Number(hovered[up.key] ?? 0) - Number(hovered[down.key] ?? 0)) },
            ]}
          />
        ) : null}
      </div>
      <DataTableToggle data={data} series={[up, down]} xLabel="Day" format={(value) => formatNumber(value)} />
    </div>
  );
}

export type BarRow = { label: string; value: number; detail?: string; href?: string | null };

export function BarList({ rows, color = BRAND, format = (value: number) => formatNumber(value), max: limit = 12, empty = 'No data yet' }: {
  rows: BarRow[];
  color?: string;
  format?: (value: number) => string;
  max?: number;
  empty?: string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const shown = rows.slice(0, limit);
  const top = Math.max(1, ...shown.map((row) => row.value));
  if (!shown.length) return <div className="admin-empty">{empty}</div>;
  return (
    <ul className="admin-barlist">
      {shown.map((row, index) => (
        <li key={`${row.label}-${index}`} onPointerEnter={() => setHover(index)} onPointerLeave={() => setHover(null)} className={hover === index ? 'hover' : ''} title={row.detail ? `${row.label}: ${format(row.value)} (${row.detail})` : `${row.label}: ${format(row.value)}`}>
          <span className="admin-barlist-label">{row.label}</span>
          <span className="admin-barlist-track">
            <span className="admin-barlist-bar" style={{ width: `${Math.max(1.5, (row.value / top) * 100)}%`, background: color }} />
          </span>
          <span className="admin-barlist-value">{format(row.value)}</span>
        </li>
      ))}
    </ul>
  );
}

const HEAT_RAMP = ['#202024', '#0f4a96', '#1757ac', '#1b64be', '#2370cd', '#257de0', '#338ced', '#519ced', '#84b9f3'];
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export function Heatmap({ cells }: { cells: Array<{ weekday: number; hour: number; count: number }> }) {
  const [hover, setHover] = useState<{ weekday: number; hour: number; count: number } | null>(null);
  const grid = new Map(cells.map((cell) => [`${cell.weekday}:${cell.hour}`, cell.count]));
  const max = Math.max(1, ...cells.map((cell) => cell.count));
  return (
    <div className="admin-heatmap">
      <div className="admin-heatmap-grid">
        <span />
        {Array.from({ length: 24 }, (_, hour) => <span key={hour} className="admin-tick admin-heat-hour">{hour % 3 === 0 ? hour : ''}</span>)}
        {WEEKDAYS.map((name, dayIndex) => (
          <HeatRow key={name} name={name} weekday={dayIndex + 1} grid={grid} max={max} onHover={setHover} />
        ))}
      </div>
      <div className="admin-heatmap-foot">
        <span className="admin-muted">{hover ? `${WEEKDAYS[hover.weekday - 1]} ${String(hover.hour).padStart(2, '0')}:00 UTC: ${formatNumber(hover.count)} plays` : 'Plays by weekday and hour (UTC)'}</span>
        <span className="admin-heat-scale">
          <span className="admin-muted">less</span>
          {HEAT_RAMP.slice(1).map((color) => <span key={color} style={{ background: color }} />)}
          <span className="admin-muted">more</span>
        </span>
      </div>
    </div>
  );
}

function HeatRow({ name, weekday, grid, max, onHover }: {
  name: string;
  weekday: number;
  grid: Map<string, number>;
  max: number;
  onHover: (cell: { weekday: number; hour: number; count: number } | null) => void;
}) {
  return (
    <>
      <span className="admin-tick admin-heat-day">{name}</span>
      {Array.from({ length: 24 }, (_, hour) => {
        const count = grid.get(`${weekday}:${hour}`) ?? 0;
        const step = count === 0 ? 0 : Math.min(HEAT_RAMP.length - 1, 1 + Math.floor((count / max) * (HEAT_RAMP.length - 2)));
        return (
          <span
            key={hour}
            className="admin-heat-cell"
            style={{ background: HEAT_RAMP[step] }}
            onPointerEnter={() => onHover({ weekday, hour, count })}
            onPointerLeave={() => onHover(null)}
          />
        );
      })}
    </>
  );
}

export function StatTile({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: 'good' | 'bad' | null }) {
  return (
    <div className="admin-tile">
      <div className="admin-tile-label">{label}</div>
      <div className="admin-tile-value">{value}</div>
      {sub ? <div className={`admin-tile-sub ${tone ?? ''}`}>{sub}</div> : null}
    </div>
  );
}

export type Column<T> = { key: string; label: string; num?: boolean; render?: (row: T) => ReactNode; sort?: (row: T) => number | string };

export function DataTable<T>({ rows, columns, onRowClick, empty = 'Nothing here yet', initialSort, tall }: {
  rows: T[];
  columns: Array<Column<T>>;
  onRowClick?: (row: T) => void;
  empty?: string;
  initialSort?: { key: string; dir: 1 | -1 };
  tall?: boolean;
}) {
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 } | null>(initialSort ?? null);
  const sorted = useMemo(() => {
    if (!sort) return rows;
    const column = columns.find((entry) => entry.key === sort.key);
    const read = column?.sort ?? ((row: T) => {
      const value = (row as Record<string, unknown>)[sort.key];
      return typeof value === 'number' ? value : String(value ?? '');
    });
    return [...rows].sort((a, b) => {
      const left = read(a);
      const right = read(b);
      if (left === right) return 0;
      return (left > right ? 1 : -1) * sort.dir;
    });
  }, [rows, columns, sort]);
  if (!rows.length) return <div className="admin-empty">{empty}</div>;
  return (
    <div className={tall ? 'admin-table-wrap tall' : 'admin-table-wrap'}>
      <table className="admin-table">
        <thead>
          <tr>
            {columns.map((column) => (
              <th
                key={column.key}
                className={column.num ? 'num' : ''}
                onClick={() => setSort((current) => ({ key: column.key, dir: current?.key === column.key ? (current.dir === 1 ? -1 : 1) : (column.num ? -1 : 1) }))}
                aria-sort={sort?.key === column.key ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}
              >
                {column.label}
                {sort?.key === column.key ? <span className="admin-sort">{sort.dir === 1 ? <CaretUp size={10} weight="bold" /> : <CaretDown size={10} weight="bold" />}</span> : null}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sorted.map((row, index) => (
            <tr key={index} onClick={onRowClick ? () => onRowClick(row) : undefined} className={onRowClick ? 'clickable' : ''}>
              {columns.map((column) => (
                <td key={column.key} className={column.num ? 'num' : ''}>
                  {column.render ? column.render(row) : String((row as Record<string, unknown>)[column.key] ?? '')}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
