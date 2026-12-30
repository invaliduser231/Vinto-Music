import type { CommandRegistry } from './commandRegistry.ts';

const MIN_LENGTH = 4;
const TWO_EDITS_LENGTH = 8;

const FIXED_SUGGESTIONS: Readonly<Record<string, string>> = {
  pla: 'play',
  ply: 'play',
  skp: 'skip',
  bassboost: 'filter bassboost',
  bass: 'filter bassboost',
  nightcore: 'filter nightcore',
  vaporwave: 'filter vaporwave',
  karaoke: 'filter karaoke',
  '8d': 'filter 8d',
};

const OTHER_BOT_COMMANDS: ReadonlySet<string> = new Set([
  'bank', 'clean', 'live', 'loot', 'lover', 'mode', 'pack', 'plan', 'ship', 'shop', 'skin', 'state', 'status', 'tempmute',
]);

function editDistance(left: string, right: string): number {
  const rows = Array.from({ length: left.length + 1 }, (_, row) => [row, ...new Array<number>(right.length).fill(0)]);
  for (let column = 0; column <= right.length; column += 1) rows[0]![column] = column;
  for (let row = 1; row <= left.length; row += 1) {
    for (let column = 1; column <= right.length; column += 1) {
      const cost = left[row - 1] === right[column - 1] ? 0 : 1;
      let best = Math.min(rows[row - 1]![column]! + 1, rows[row]![column - 1]! + 1, rows[row - 1]![column - 1]! + cost);
      if (row > 1 && column > 1 && left[row - 1] === right[column - 2] && left[row - 2] === right[column - 1]) {
        best = Math.min(best, rows[row - 2]![column - 2]! + 1);
      }
      rows[row]![column] = best;
    }
  }
  return rows[left.length]![right.length]!;
}

export function suggestCommand(registry: CommandRegistry, input: string): string | null {
  const name = input.toLowerCase();
  if (Object.hasOwn(FIXED_SUGGESTIONS, name)) return FIXED_SUGGESTIONS[name]!;
  if (name.length < MIN_LENGTH || OTHER_BOT_COMMANDS.has(name)) return null;

  const allowed = name.length >= TWO_EDITS_LENGTH ? 2 : 1;
  let best = allowed + 1;
  let matches: string[] = [];
  for (const candidate of [...registry.commands.keys(), ...registry.aliases.keys()]) {
    if (candidate.length < MIN_LENGTH || candidate[0] !== name[0]) continue;
    const command = registry.resolve(candidate);
    if (!command || command.hidden === true) continue;
    const distance = editDistance(name, candidate);
    if (distance > allowed || distance > best) continue;
    if (distance < best) matches = [];
    best = distance;
    matches.push(candidate);
  }
  const commands = new Set(matches.map((match) => registry.resolve(match)!.name));
  return commands.size === 1 ? matches[0]! : null;
}
