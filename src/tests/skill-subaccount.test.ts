import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const read = (path: string) => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');

describe('Agent subaccount guidance', () => {
  for (const skill of ['xapi', 'xapi-provider', 'xapi-workers']) {
    it(`covers local profile management in the standalone ${skill} skill`, () => {
      const guide = read(`skills/${skill}/SKILL.md`);
      const name = guide.match(/`XAPI_PROFILE=([a-z0-9][a-z0-9_-]{0,63})`/)?.[1];
      expect(name).toBeDefined();
      for (const command of [
        '--help', `add ${name}`, `add ${name} --replace`, 'list', 'show',
        `show --profile ${name}`, 'default', `default ${name}`, 'default --clear', `remove ${name}`,
      ]) {
        expect(guide).toContain(`\`xapi-to profile ${command}\``);
      }
    });
  }

  for (const file of ['SKILL.md', 'guides/ai.md', 'guides/sms.md']) {
    it(`distinguishes parent funding from standalone top-ups in ${file}`, () => {
      const guidance = read('skills/xapi/' + file).split('**Insufficient balance**')[1].split('\n\n')[0];
      expect(guidance).toMatch(/confirm.*issuer/i);
      expect(guidance).toMatch(/subaccount.*parent.*fund.*Agents/i);
      expect(guidance).toMatch(/standalone.*#account-management/);
      expect(guidance).toContain('XAPI_PROFILE');
      expect(guidance).toContain('--profile');
      expect(read('skills/xapi/' + file)).not.toMatch(/xapi-to topup (?!.*--profile )/);
    });
  }

  for (const file of ['xapi-workers/SKILL.md', 'xapi/guides/workers.md']) {
    it(`separates parent funding from Worker recovery in ${file}`, () => {
      const guide = read('skills/' + file).split('## Insufficient balance')[1].split('\n## ')[0].replace(/\s+/g, ' ');
      expect(guide).toMatch(/confirm.*issuer.*VIRTUAL.*ambiguous/);
      expect(guide).toMatch(/subaccount.*parent.*key limit.*fund.*Console → Agents/);
      expect(guide).toContain('Never generate a payment link for a subaccount');
      expect(guide).toContain('Funding alone does not resume');
      expect(guide).toMatch(/Worker ID.*--env.*XAPI_PROFILE.*--profile/);
      expect(guide).toMatch(/retention show.*retention resume.*financial retention.*authorized recovery/);
    });
  }

  for (const file of ['README.md', 'skills/xapi-provider/reference/lifecycle-management.md', 'skills/xapi/guides/agents.md']) {
    it(`documents preview selection and costs in ${file}`, () => {
      const markdown = read(file);
      const guide = markdown.replace(/\s+/g, ' ');
      expect(guide).toMatch(/parent.*own key.*direct Agent|direct Agent.*parent.*own key/i);
      for (const command of ['list --service-id "$SERVICE_ID"', 'get "$ACTION_ID"', 'call "$ACTION_ID"']) {
        const line = markdown.split(/\r?\n/).find(s => s.includes('xapi-to ' + command + ' '));
        expect(line?.trim().split(/\s+/)).toContain('--preview');
      }
      expect(guide).toContain('share the creator quota');
      expect(guide).toContain('does not pin');
      expect(guide).toMatch(/upstream provider may (still )?charge/i);
      expect(guide).toContain('actualCostUsd');
      expect(guide).toMatch(/zero (cost|charge) does not (prove|confirm) a preview/i);
    });
  }

  it('keeps the Agent workflow usable with only the xapi skill installed', () => {
    expect(read('skills/xapi/SKILL.md')).toContain('(guides/agents.md)');
    expect(read('skills/xapi/guides/agents.md')).not.toContain('../../xapi-provider/');
  });

  it('routes Agent key management to the parent in the provider skill', () => {
    const guide = read('skills/xapi-provider/SKILL.md').replace(/\s+/g, ' ');
    expect(guide).toContain('Agents → Keys');
    expect(guide).toMatch(/parent.*full account login/i);
    expect(guide).not.toContain('Only the owner, logged in');
  });
});
