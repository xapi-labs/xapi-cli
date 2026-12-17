import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { selectProfile, showConfig } from '../config.ts';
import { err, getFormat, output } from '../format.ts';
import { defaultProfile, listProfiles, removeProfile, saveProfile, setDefaultProfile } from '../profiles.ts';

const HELP = `xapi-to profile - Manage named local API keys

  profile add <name> [--replace]   Enter a hidden key or pipe a single key on stdin
  profile list                     Show names, fingerprints and the saved default
  profile show [--profile <name>]  Show the effective key source without the key
  profile default [<name>]         Get or set the default for future commands
  profile default --clear          Clear only the saved default. Environment and flag selections still apply.
  profile remove <name>            Delete a local profile and its cached session

Use lowercase letters, digits, _ or - in a name. Start with a letter or digit.
Select a profile with --profile <name> or XAPI_PROFILE. Unset both XAPI_KEY
and XAPI_API_KEY first. The flag overrides XAPI_PROFILE.
Without either selector, precedence is XAPI_KEY, XAPI_API_KEY, saved default,
then ~/.xapi/config.json. Missing profiles stop the command.
For concurrent agents, give each process its own XAPI_PROFILE.
`;

async function inputKey(): Promise<string> {
  if (!process.stdin.isTTY) return readFileSync(0, 'utf8').trim();
  // Readline handles editing in raw mode. Discard its terminal echo.
  const sink = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const reader = createInterface({ input: process.stdin, output: sink, terminal: true, historySize: 0 });
  process.stderr.write('API key (hidden): ');
  try {
    return await new Promise<string>((resolve, reject) => {
      reader.once('line', line => resolve(line.trim()));
      reader.once('SIGINT', () => reader.close());
      reader.once('close', () => reject(new Error('Profile input cancelled.')));
    });
  } finally {
    reader.close();
    process.stderr.write('\n');
  }
}

export async function profile(args: string[], flags: Record<string, string>) {
  const [command, name] = args;
  if (flags.help || !command) {
    console.log(HELP);
    return;
  }
  for (const flag of Object.keys(flags)) {
    if (flag === 'format' || (flag === 'profile' && command === 'show')) continue;
    if (flag === 'replace' && command === 'add' && flags.replace === 'true') continue;
    if (flag === 'clear' && command === 'default' && flags.clear === 'true') continue;
    err('Invalid profile option. Run "xapi-to profile --help".');
  }
  if (args.length > 2 || (name !== undefined && (command === 'list' || command === 'show' || flags.clear))) {
    err('Unexpected argument. Never pass an API key on the command line.');
  }

  switch (command) {
    case 'list': {
      const rows = listProfiles();
      // The table renderer derives columns from the first row. Keep the
      // heterogeneous JSON contract and normalize only mixed tables.
      if (getFormat() === 'table' && rows.some(row => row.error)) {
        return output(rows.map(({ name, default: saved, fingerprint, error }) =>
          ({ name, default: saved, fingerprint, error })));
      }
      return output(rows);
    }
    case 'show':
      selectProfile(flags.profile);
      return output(showConfig());
    case 'default':
      return output({ default: flags.clear || name !== undefined ? setDefaultProfile(name) : defaultProfile() ?? null });
    case 'add':
      if (!name) err('Usage: xapi-to profile add <name> [--replace]');
      await saveProfile(name, flags.replace === 'true', inputKey);
      return output({ saved: name });
    case 'remove':
      if (!name) err('Usage: xapi-to profile remove <name>');
      removeProfile(name);
      return output({ removed: name });
    default:
      err('Unknown profile command. Run "xapi-to profile --help".');
  }
}
