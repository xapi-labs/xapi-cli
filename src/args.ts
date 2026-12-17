/**
 * CLI argument parser.
 *
 * Supports:
 *   --flag value        space-separated value
 *   --flag=value        inline value (also allows values that start with "--")
 *   --flag              boolean (stored as "true")
 *   --                  end of flags; everything after is treated as positional
 */

export interface ParsedArgs {
  positional: string[];
  flags: Record<string, string>;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  let i = 0;
  let onlyPositional = false;
  while (i < argv.length) {
    const arg = argv[i];
    if (!onlyPositional && arg === '--') {
      // A bare "--" ends flag parsing; the rest is positional.
      onlyPositional = true;
      i++;
      continue;
    }
    if (!onlyPositional && arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      // Some commands tolerate unknown options. Never silently charge a
      // different account for a recognizable profile selector.
      if (key !== 'profile' && /^profile(?:[-_]?(?:name|id))?$/i.test(key)) {
        throw new Error('Unsupported profile selector. Use --profile <name>.');
      }
      const next = argv[i + 1];
      let value: string | undefined;
      if (eq !== -1) value = arg.slice(eq + 1);
      else if (next !== undefined && !next.startsWith('--')) value = argv[++i];

      // Check before replacing a missing value with the boolean sentinel.
      if (key === 'profile') {
        if (!value?.trim()) throw new Error('--profile requires a name');
        if ('profile' in flags) throw new Error('Specify --profile only once');
      }
      if (key === 'idempotency-key' || key === 'idempotencyKey') {
        if (!value?.trim()) throw new Error('--idempotency-key requires a non-empty value');
        if ('idempotency-key' in flags || 'idempotencyKey' in flags) {
          throw new Error('Specify --idempotency-key only once');
        }
      }
      if (key === 'preview' && 'preview' in flags) {
        throw new Error('Specify --preview only once');
      }
      flags[key] = value ?? 'true';
      i++;
    } else {
      positional.push(arg);
      i++;
    }
  }
  return { positional, flags };
}
