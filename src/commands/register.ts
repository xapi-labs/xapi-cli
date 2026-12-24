/**
 * register command: create a new user account
 *
 * POST /auth/register — no auth required
 * Returns apiKey (shown once), referralCode, and a private OAuth account-upgrade URL
 * Automatically saves apiKey to ~/.xapi/config.json
 *
 * Optional referral code (please replace xapito to the actual referral code):
 *   xapi-to register --referral-code xapito
 *   xapi-to register --referralCode xapito     # alias
 *   xapi-to register xapito                    # positional shorthand
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { XAPI_API_HOST, configWriteTarget, getApiKeySource, getConfig, saveConfig, scheme, assertAllowedHost } from '../config.ts';
import { configDir, writeLocal } from '../profiles.ts';
import { output, err } from '../format.ts';

interface RegisterResponse {
  apiKey: string;
  referralCode: string;
  bindUrl?: string;
  claimUrl?: string;
  user: { id: string; accountType: string };
}

export const REGISTER_HELP = `xapi-to register - Create a virtual xAPI account

USAGE
  xapi-to register [referral-code] [flags]

Open the returned private bindUrl and sign in with X, Google, GitHub or Apple.
A sign-in that is new to xAPI upgrades this same account. If the sign-in
already has an xAPI account, you can add this account to it as an Agent
(sub-account) instead; accounts are never merged. The link contains your API
key. Keep it private.

FLAGS
  --referral-code <code>    Submit an inviter's referral code
  --referralCode <code>     Alias for --referral-code
  --force                   Replace an existing file-based API key
  --format json|pretty|table  Output format

The API key is saved to ~/.xapi/config.json. If XAPI_KEY or XAPI_API_KEY is set,
unset it before registering because environment variables override the saved file.
Registration is disabled when a profile is selected, even with --force.
Do not register over an unreadable, read-only or busy configuration.
If registration succeeds but saving fails, do not register again. Check the
error for a private recovery file. The CLI never selects it automatically.
`;

function validateRegisterResponse(value: unknown): RegisterResponse {
  const res = value as Partial<RegisterResponse> | null;
  if (!res || typeof res.apiKey !== 'string' || !res.apiKey.trim()) {
    throw new Error('invalid register response: missing apiKey');
  }
  if (typeof res.referralCode !== 'string' || !res.user || typeof res.user.id !== 'string') {
    throw new Error('invalid register response: missing account details');
  }
  return res as RegisterResponse;
}

async function registerAccount(referralCode?: string): Promise<RegisterResponse> {
  assertAllowedHost(XAPI_API_HOST);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(`${scheme(XAPI_API_HOST)}://${XAPI_API_HOST}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(referralCode ? { referralCode } : {}),
      signal: controller.signal,
      redirect: 'manual',
    });
    if (res.status >= 300 && res.status < 400) {
      throw new Error(`refusing to follow redirect to "${res.headers.get('location') ?? '?'}"`);
    }
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    return validateRegisterResponse(await res.json());
  } finally {
    clearTimeout(timer);
  }
}

export async function register(args: string[], flags: Record<string, string>) {
  if (flags.help) {
    console.log(REGISTER_HELP);
    return;
  }
  try {
    const cfg = getConfig();
    const force = flags.force === 'true' || flags.force === '1' || flags.force === 'yes';
    const source = getApiKeySource();
    if (source === 'profile') {
      err('register cannot replace a profile', 'Unset XAPI_PROFILE and clear the default profile before registering.');
    }
    if (source === 'XAPI_KEY' || source === 'XAPI_API_KEY') {
      err(
        'register cannot replace an API key supplied by an environment variable',
        `Unset ${source} first; it would continue to override the newly saved key.`,
      );
    }
    if (cfg.apiKey && !force) {
      err('register would overwrite existing apiKey', 'Run "xapi-to register --force" to create a new account and replace the saved key.');
    }

    // 邀请码来源优先级：--referral-code > --referralCode > 第一个位置参数
    const rawReferral =
      flags['referral-code'] ?? flags['referralCode'] ?? args[0];
    if (rawReferral === 'true') {
      err('--referral-code requires a code');
    }
    const referralCode =
      typeof rawReferral === 'string' && rawReferral.length > 0
        ? rawReferral
        : undefined;

    const target = configWriteTarget({ registration: true });
    const res = await registerAccount(referralCode);
    const bindUrl = res.bindUrl || res.claimUrl;

    try {
      saveConfig({ apiKey: res.apiKey }, { ...target, apiKey: cfg.apiKey });
    } catch (error) {
      // The service only returns the new key once. Keep it off stderr and
      // out of the active config, even if two registrations finish together.
      const file = join(configDir, `registration-${randomUUID()}.key`);
      let recovery: string;
      try {
        writeLocal(file, res.apiKey, false);
        recovery = `Private recovery key saved to ${file}. Import it via stdin and remove the file after verification.`;
      } catch {
        recovery = 'Could not save a recovery key. Contact support.';
      }
      err('Account created but local configuration was not updated', {
        reason: error instanceof Error ? error.message : 'Local save failed',
        userId: res.user.id,
        recovery,
        next: 'Do not register again. Check the active account with xapi-to config show.',
      });
    }

    output({
      apiKey: res.apiKey,
      user: res.user,
      referralCode: res.referralCode,
      bindUrl,
      // Keep the backend's legacy field visible while clients migrate to bindUrl.
      claimUrl: res.claimUrl || bindUrl,
      // The backend may accept the registration while ignoring an invalid code,
      // so only report that the code was submitted, not that a referral exists.
      ...(referralCode ? { referralCodeProvided: referralCode } : {}),
      note: force && cfg.apiKey
        ? 'apiKey replaced in ~/.xapi/config.json'
        : 'apiKey saved to ~/.xapi/config.json',
    }, flags.format as any);
  } catch (e: any) {
    err('register failed', e.message);
  }
}
