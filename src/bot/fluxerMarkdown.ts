export type TimestampStyle = 'd' | 'D' | 't' | 'T' | 'f' | 'F' | 's' | 'S' | 'R';

export type AdmonitionKind = 'NOTE' | 'TIP' | 'IMPORTANT' | 'WARNING' | 'CAUTION';

function toUnixSeconds(value: Date | number | string | null | undefined): number | null {
  if (value == null) return null;

  const ms = value instanceof Date
    ? value.getTime()
    : (typeof value === 'number' ? value : Date.parse(String(value)));

  if (!Number.isFinite(ms)) return null;
  return Math.floor(ms / 1000);
}

export function timestampTag(
  value: Date | number | string | null | undefined,
  style: TimestampStyle = 'f',
): string {
  const seconds = toUnixSeconds(value);
  if (seconds == null) return '';
  return `<t:${seconds}:${style}>`;
}

export function relativeTimestamp(value: Date | number | string | null | undefined): string {
  return timestampTag(value, 'R');
}

export function relativeFromNow(offsetSeconds: number): string {
  if (!Number.isFinite(offsetSeconds)) return '';
  return relativeTimestamp(Date.now() + Math.round(offsetSeconds) * 1000);
}

export function heading(text: string | null | undefined, level: 1 | 2 | 3 = 3): string {
  const safe = String(text ?? '').trim();
  if (!safe) return '';
  return `${'#'.repeat(level)} ${safe.replace(/\r?\n/g, ' ')}`;
}

export function subtext(text: string | null | undefined): string {
  const safe = String(text ?? '').trim();
  if (!safe) return '';
  return safe
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => `-# ${line}`)
    .join('\n');
}

export function admonition(kind: AdmonitionKind, text: string | null | undefined): string {
  const safe = String(text ?? '').trim();
  if (!safe) return '';
  const body = safe
    .split(/\r?\n/)
    .map((line) => `> ${line.trim()}`.trimEnd())
    .join('\n');
  return `> [!${kind}]\n${body}`;
}

const ESCAPED_OR_SPECIAL = /\\[\\*_~`|<>[\]()@#:.-]|[\\*_~`|<>[\]]/g;

export function escapeMarkdown(text: string | null | undefined): string {
  const value = String(text ?? '');
  if (!value) return '';
  return value
    .replace(/(^|[^\\]):([A-Za-z+][\w+-]*):/g, '$1\\:$2:')
    .replace(ESCAPED_OR_SPECIAL, (match) => (match.length === 2 ? match : `\\${match}`))
    .replace(/(^|[^\\])@(everyone|here)/g, '$1\\@$2')
    .replace(/^([ \t]*)([#-])/gm, '$1\\$2')
    .replace(/^([ \t]*\d+)\.(?=[ \t])/gm, '$1\\.');
}

function stripLinkBrackets(label: string): string {
  const stripped = label.replace(/\\?[[\]]/g, '');
  const trailing = /\\+$/.exec(stripped)?.[0].length ?? 0;
  return (trailing % 2 === 1 ? stripped.slice(0, -1) : stripped).trim();
}

export function maskedLink(label: string, url: string | null | undefined, options: { embed?: boolean } = {}): string {
  const safeLabel = stripLinkBrackets(String(label ?? '').trim());
  const safeUrl = String(url ?? '').trim();
  if (!safeLabel) return '';
  if (!/^https?:\/\//i.test(safeUrl) || /[\s<>()]/.test(safeUrl)) return safeLabel;
  return options.embed === true ? `[${safeLabel}](${safeUrl})` : `[${safeLabel}](<${safeUrl}>)`;
}
