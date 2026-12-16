import { translateOptional } from '../../i18n/index.ts';
import type { CommandDefinition } from '../../types/core.ts';

export interface FblTarget {
  apiBase: string;
  botId: string;
  token: string;
}

export interface FblCommand {
  name: string;
  description?: string;
  usage?: string;
  category?: string;
  kind: 'prefix';
}

const MAX_COMMANDS = 200;
const MAX_NAME = 64;
const MAX_DESCRIPTION = 300;
const MAX_USAGE = 200;
const MAX_CATEGORY = 40;

function clip(value: string | null | undefined, max: number): string | undefined {
  const text = String(value ?? '').trim();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function endpoint(target: FblTarget, path: string): string {
  return `${target.apiBase}/api/v1/bots/${encodeURIComponent(target.botId)}/${path}`;
}

async function send(
  target: FblTarget,
  path: string,
  method: 'POST' | 'PUT',
  body: unknown,
  fetchImpl: typeof fetch,
): Promise<void> {
  const res = await fetchImpl(endpoint(target, path), {
    method,
    headers: {
      Authorization: target.token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`FBL ${path} ${method} failed: ${res.status} ${res.statusText}`);
  }
}

export async function pushFblStats(
  opts: FblTarget & { guildCount: number },
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  await send(opts, 'stats', 'POST', { server_count: opts.guildCount }, fetchImpl);
}

export function buildFblCommands(commands: readonly CommandDefinition[]): FblCommand[] {
  const seen = new Set<string>();
  const result: FblCommand[] = [];
  for (const command of commands) {
    if (command.hidden === true) continue;
    const name = clip(command.name, MAX_NAME);
    if (!name || seen.has(name)) continue;
    seen.add(name);

    const description = translateOptional(`cmd.${command.name}.description`, 'en') ?? command.description;
    const category = command.category
      ? translateOptional(`help.category.${command.category}`, 'en') ?? command.category
      : undefined;

    const entry: FblCommand = { name, kind: 'prefix' };
    const clippedDescription = clip(description, MAX_DESCRIPTION);
    const clippedUsage = clip(command.usage, MAX_USAGE);
    const clippedCategory = clip(category, MAX_CATEGORY);
    if (clippedDescription) entry.description = clippedDescription;
    if (clippedUsage) entry.usage = clippedUsage;
    if (clippedCategory) entry.category = clippedCategory;
    result.push(entry);
    if (result.length >= MAX_COMMANDS) break;
  }
  return result;
}

export async function pushFblCommands(
  opts: FblTarget & { commands: FblCommand[] },
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  await send(opts, 'commands', 'PUT', { commands: opts.commands }, fetchImpl);
}
