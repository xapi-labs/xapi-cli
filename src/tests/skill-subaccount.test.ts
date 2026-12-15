import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const read = (path: string) => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');

describe('Agent subaccount guidance', () => {
  for (const file of ['SKILL.md', 'guides/ai.md', 'guides/sms.md']) {
    it(`distinguishes parent funding from standalone top-ups in ${file}`, () => {
      const guidance = read('skills/xapi/' + file).split('**Insufficient balance**')[1].split('\n\n')[0];
      expect(guidance).toMatch(/confirm.*issuer/i);
      expect(guidance).toMatch(/subaccount.*parent.*fund.*Agents/i);
      expect(guidance).toMatch(/standalone.*xapi-to topup/);
    });
  }

  for (const file of ['README.md', 'skills/xapi-provider/reference/lifecycle-management.md']) {
    it(`documents preview selection and costs in ${file}`, () => {
      const guide = read(file).replace(/\s+/g, ' ');
      expect(guide).toMatch(/parent.*own key.*direct Agent|direct Agent.*parent.*own key/i);
      for (const cmd of ['list', 'get', 'call']) {
        expect(guide).toMatch(new RegExp(`xapi-to ${cmd} [^\n]{1,60}--preview`));
      }
      expect(guide).toContain('share the creator quota');
      expect(guide).toContain('does not pin');
      expect(guide).toMatch(/upstream provider may (still )?charge/i);
    });
  }
});
