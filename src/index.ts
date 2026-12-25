#!/usr/bin/env node
/**
 * xapi CLI - agent-friendly command-line interface for xapi
 *
 * Usage:
 *   xapi-to list [--source capability|api] [--page N] [--page-size N] [--category X]
 *   xapi-to search <query> [--source capability|api] [--category X] [--include-all-versions]
 *   xapi-to categories [--source capability|api]
 *   xapi-to services [--page N] [--page-size N] [--category X]
 *   xapi-to get <id> [--code curl|py|js|ts|go]
 *   xapi-to get-batch <id> [id ...]
 *   xapi-to call <id> --input '{"k":"v"}' [--code curl|py|js|ts|go]
 *   xapi-to sandbox run --command <shell>
 *   xapi-to workers list
 *
 *   xapi-to config show
 *   xapi-to config set apiKey=<key>
 *   xapi-to config health
 *   xapi-to health
 *
 * Global flags:
 *   --format json|pretty|table   output format (default: json)
 *   --help                       show help
 *
 * Env vars:
 *   XAPI_KEY       API key
 *   XAPI_ACTION_HOST   Action service host (default: action.xapi.to)
 *   XAPI_SANDBOX_HOST  Sandbox gateway host (default: sandbox.xapi.to)
 *   XAPI_OUTPUT        default output format (json|pretty|table)
 */

import * as actionCmds from './commands/action.ts';
import * as cfgCmds from './commands/config.ts';
import { profile } from './commands/profile.ts';
import { selectProfile } from './config.ts';
const { CONFIG_HELP } = cfgCmds;
import * as regCmds from './commands/register.ts';
import * as topupCmds from './commands/topup.ts';
import * as balanceCmds from './commands/balance.ts';
import * as usageCmds from './commands/usage.ts';
import * as earningsCmds from './commands/earnings.ts';
import * as oauthCmds from './commands/oauth.ts';
import * as taskCmds from './commands/task.ts';
import * as sandboxCmds from './commands/sandbox.ts';
import * as providerCmds from './commands/provider.ts';
import * as skillCmds from './commands/skill.ts';
import * as workersCmds from './commands/workers.ts';
const { OAUTH_HELP } = oauthCmds;
import { parseArgs } from './args.ts';
import { withHttpSession } from './client.ts';
import { err } from './format.ts';

// ── Help ──────────────────────────────────────────────────────────────────────

const HELP = `xapi-to - agent-friendly CLI for xapi

USAGE
  xapi-to <command> [args] [flags]

COMMANDS
  list                              List all actions
    --source capability|api         Filter by source type
    --page N  --page-size N         Pagination
    --category <name>               Filter by category
    --service-id <id>               Filter by service
    --preview                       Include your own and direct Agents' previews
  search <query>                    Search actions by keyword (--all-versions: 含非默认但仍在跑的大版本)
    --source capability|api         Filter by source type
    --category <name>               Filter by category
    --page N  --page-size N         Pagination
    --sort default|relevance|price  Recommended, strongest match, or comparable price
    --include-all-versions          Include active non-default major versions
    --preview                       Include your own and direct Agents' previews
  categories                        List all action categories
    --source capability|api         Filter by source type
    --preview                       Include your own and direct Agents' previews
  services                          List all services
    --page N  --page-size N         Pagination
    --category <name>               Filter by category
    --preview                       Include your own and direct Agents' previews
  get <id> [--method GET|POST|...]   Get action schema (filter by HTTP method)
    --code <target>                  Generate code snippet (curl, py, js, ts, go)
    --preview                        Resolve your own and direct Agents' previews
  get-batch <id> [id ...]           Get up to 100 action schemas
    --preview                       Resolve your own and direct Agents' previews
  call <id> --input '{"key":"val"}'  Execute an action
    --method GET|POST|...            Override HTTP method
    --output <path>                   Save a raw binary response to a new file
    --output-json <path>              Save the full JSON response to a new private file
    --stream                          Forward HTTP SSE frames unchanged
    --preview                         Call your own or a direct Agent's preview
    --code <target>                  Generate code snippet instead of executing
    Variants: python.requests, python.httpx, javascript.fetch, javascript.axios

  task poll <task_id>                Poll async task once (wraps task.poll)
  task wait <task_id>                Wait until async task completes
    --interval <duration>            Poll interval, e.g. 2s (default: 2s)
    --timeout <duration>             Max wait duration, e.g. 10m
    --max-attempts <number>          Max poll attempts

  sandbox <command>                  Managed cloud sandbox lifecycle
    run --command <shell>            Quote, create, execute, and auto-terminate
    offerings|quote|list|history|get|create|wait|exec|ps|logs|kill
    file|port|extension|audit|suspend|resume|snapshot|terminate
    Run "xapi-to sandbox --help" for selection and safety flags

  provider <command>                 Manage provider services, releases, metrics, events, and linked skills
    list|get|create|update|versions|version|major|revision
    publish|rollback|default-major|deprecate|restore|review|diff
    metrics|events|skill|delete
    Run "xapi-to provider --help" for metadata and lifecycle flags

  skill <command>                    Upload and submit service usage skills
    spec|submit|status|wait
    Run "xapi-to skill --help" for local directory and GitHub workflows

  workers <command>                  Deploy and manage hosted Cloudflare Workers
    list|get|create|deploy|budget|audit|bindings|provider-status|delete
    Run "xapi-to workers --help" for budgets, environments, and deploy flags

  oauth bind [--provider twitter]   Bind Twitter OAuth to your API key
  oauth status                      List current OAuth bindings
  oauth unbind <binding-id>         Remove an OAuth binding
  oauth providers                   List available OAuth providers

  register [referral-code]          Create a new user account (apiKey saved automatically)
    --referral-code <code>          Register with an inviter's referral code (also: --referralCode, or as positional arg)
    --force                         Replace an existing file-based apiKey
  balance                           Show current account balance
  usage <request-id>                Show a finalized per-request cost receipt
  usage wait <request-id>           Wait until a request receipt is finalized
    --interval <duration>           Poll interval (default: 1s)
    --timeout <duration>            Max wait duration (default: 30s)
  earnings [summary]                Show spendable balance and provider earnings
  earnings list                    List provider earning records
  earnings transfer <usd> --idempotency-key <key>
                                    Reinvest settled earnings into xapi balance
  topup [--amount <usd>] [--method stripe|x402]   Generate payment URL

  health                            Check backend connectivity

  profile add|list|show|remove|default   Manage named local keys (profile --help)
  config show                       Show current config
  config set apiKey=<key>           Save API key to ~/.xapi/config.json
  config health                     Check backend connectivity (alias: xapi-to health)

AGENT SUBACCOUNTS
  Use the Agent key issued by the parent for balance and usage.
  Account selectors such as --agent and --agent-id are unsupported.
  For funding, the parent signs in to Console → Agents. Agents cannot top up directly.
  Use the parent's own key with --preview for direct Agents only. The creator quota
  is shared. Upstream charges may apply. The flag does not pin a revision.
  Zero cost does not prove a preview. Check the calling key's logs in the console.

GLOBAL FLAGS
  --profile <name>                  Use one saved key for this command
  --format json|pretty|table        Output format (default: json)
  --help                            Show help (use with a command for details, e.g. xapi-to get --help)

ENV VARS
  XAPI_PROFILE      Select a saved profile for this process
  XAPI_KEY          API key (conflicts with --profile and XAPI_PROFILE)
  XAPI_API_KEY      Compatible API key alias
  XAPI_ACTION_HOST   Action service host (default: action.xapi.to)
  XAPI_API_HOST      Auth/account service host (default: api.xapi.to)
  XAPI_SANDBOX_HOST  Sandbox gateway host (default: sandbox.xapi.to)
  XAPI_OUTPUT        Default output format
  XAPI_TRANSFER_IDLE_TIMEOUT_MS  SSE/download idle timeout (default: 60000)

EXAMPLES
  xapi-to register
  xapi-to register --referral-code xapito          # register with an inviter's referral code
  xapi-to register xapito                          # positional shorthand
  xapi-to list --format table
  xapi-to list --source capability
  xapi-to search twitter --source api
  xapi-to get twitter.tweet_detail
  xapi-to get-batch twitter.tweet_detail crypto.token.price
  xapi-to get twitter.tweet_detail --code curl
  xapi-to get twitter.tweet_detail --code py --format pretty
  xapi-to call twitter.tweet_detail --input '{"tweet_id":"1234567890"}'
  xapi-to call openrouter.audio_speech --input '{"body":{"input":"Hello"}}' --output speech.mp3
  xapi-to call twitter.tweet_detail --input '{"tweet_id":"1234567890"}' --code python
  xapi-to task poll 550e8400-e29b-41d4-a716-446655440000
  xapi-to task wait 550e8400-e29b-41d4-a716-446655440000 --interval 2s --timeout 10m
  xapi-to sandbox run --command 'python3 -c "print(6*7)"'
  xapi-to workers list --format table
  xapi-to categories
  xapi-to services --format table
  xapi-to profile add research
  xapi-to balance --profile research
  xapi-to config set apiKey=-
  xapi-to earnings
  xapi-to usage c7fe24d5-e1d4-4bc1-a9bb-e16df8ab93b0
  xapi-to usage wait c7fe24d5-e1d4-4bc1-a9bb-e16df8ab93b0 --timeout 1m
  xapi-to earnings transfer 1 --idempotency-key reinvest-001
  xapi-to provider update svc_123 --about-file ./ABOUT.md --website https://example.com
  xapi-to provider publish svc_123 rev_456 --changelog-file ./CHANGELOG.md
  xapi-to skill submit --dir ./skills/my-service
  xapi-to provider skill link svc_123 11111111-1111-4111-8111-111111111111
  xapi-to health
`;

// ── Router ────────────────────────────────────────────────────────────────────

async function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    err(error instanceof Error ? error.message : 'Invalid command arguments');
  }
  const { positional, flags } = parsed;
  // Never silently execute against the current key when another account was requested.
  if (Object.keys(flags).some(key => /^(?:agent|sub[-_]?account|account)(?:[-_]?id)?$/i.test(key))) {
    err('Unsupported account selector', 'Use the intended account’s key. For parent management, sign in to Console → Agents.');
  }

  if (positional.length === 0) {
    console.log(HELP);
    process.exit(0);
  }

  // inject format from flag into env so format.ts picks it up
  if (flags.format) {
    if (!['json', 'pretty', 'table'].includes(flags.format)) {
      console.error(JSON.stringify({
        error: `invalid --format value: ${flags.format}`,
        hint: 'expected json, pretty, or table',
      }));
      process.exit(1);
    }
    process.env.XAPI_OUTPUT = flags.format;
  }

  const [cmd, ...rest] = positional;

  if ('preview' in flags && !['list', 'search', 'categories', 'services', 'get', 'get-batch', 'call'].includes(cmd)) {
    err('--preview is only available for Action commands', 'It cannot simulate account changes or transfers.');
  }

  try {
    if (cmd === 'profile') return await profile(rest, flags);
    const localOnly = (cmd === 'call' && flags.code) ||
      (cmd === 'workers' && (rest[0] === 'templates' || rest[0] === 'init' ||
        (rest[0] === 'resources' && ['add', 'update', 'remove'].includes(rest[1])) ||
        (rest[0] === 'plan' && flags.local === 'true') ||
        (rest[0] === 'd1' && rest[1] === 'migrations' && rest[2] === 'plan')));
    // Local operations need no implicit key. Still validate an explicit
    // selection, including the name used in generated Worker commands.
    if (!flags.help && (!localOnly || flags.profile !== undefined || process.env.XAPI_PROFILE !== undefined)) {
      selectProfile(flags.profile);
    }
    delete flags.profile;
  } catch (error) {
    err(error instanceof Error ? error.message : 'Unable to select profile');
  }

  switch (cmd) {
    // ── Action commands (top-level) ──
    case 'list':       return actionCmds.actionList(rest, flags);
    case 'search':     return actionCmds.actionSearch(rest, flags);
    case 'categories': return actionCmds.actionCategories(rest, flags);
    case 'services':   return actionCmds.actionServices(rest, flags);
    case 'get':        return actionCmds.actionGet(rest, flags);
    case 'get-batch':  return actionCmds.actionBatchGet(rest, flags);
    case 'call':       return actionCmds.actionCall(rest, flags);
    case 'provider':   return providerCmds.provider(rest, flags);
    case 'skill':      return skillCmds.skill(rest, flags);
    case 'task': {
      if (rest.length === 0) {
        console.log(taskCmds.taskHelp());
        process.exit(0);
      }
      const [subCmd, ...subRest] = rest;
      switch (subCmd) {
        case 'poll': return taskCmds.taskPoll(subRest, flags);
        case 'wait': return taskCmds.taskWait(subRest, flags);
        default:
          console.error(JSON.stringify({ error: `unknown task command: ${subCmd}`, hint: 'valid commands: poll, wait' }));
          process.exit(1);
      }
      break;
    }
    case 'sandbox': {
      if (rest.length === 0) {
        console.log(sandboxCmds.SANDBOX_HELP);
        process.exit(0);
      }
      const [subCmd, ...subRest] = rest;
      switch (subCmd) {
        case 'offerings': return sandboxCmds.sandboxOfferings(subRest, flags);
        case 'quote': return sandboxCmds.sandboxQuote(subRest, flags);
        case 'list': return sandboxCmds.sandboxList(subRest, flags);
        case 'history': return sandboxCmds.sandboxHistory(subRest, flags);
        case 'get': return sandboxCmds.sandboxGet(subRest, flags);
        case 'create': return sandboxCmds.sandboxCreate(subRest, flags);
        case 'wait': return sandboxCmds.sandboxWait(subRest, flags);
        case 'exec': return sandboxCmds.sandboxExec(subRest, flags);
        case 'ps': return sandboxCmds.sandboxPs(subRest, flags);
        case 'logs': return sandboxCmds.sandboxLogs(subRest, flags);
        case 'kill': return sandboxCmds.sandboxKill(subRest, flags);
        case 'file': return sandboxCmds.sandboxFile(subRest, flags);
        case 'port': return sandboxCmds.sandboxPort(subRest, flags);
        case 'extension': return sandboxCmds.sandboxExtension(subRest, flags);
        case 'audit': return sandboxCmds.sandboxAudit(subRest, flags);
        case 'snapshot': return sandboxCmds.sandboxSnapshot(subRest, flags);
        case 'suspend': return sandboxCmds.sandboxState('suspend', subRest, flags);
        case 'resume': return sandboxCmds.sandboxState('resume', subRest, flags);
        case 'terminate': return sandboxCmds.sandboxState('terminate', subRest, flags);
        case 'run': return sandboxCmds.sandboxRun(subRest, flags);
        default:
          console.error(JSON.stringify({
            error: `unknown sandbox command: ${subCmd}`,
            hint: 'run xapi-to sandbox --help',
          }));
          process.exit(1);
      }
      break;
    }

    case 'workers':
      return workersCmds.workersCommand(rest, flags);

    // ── OAuth commands ──
    case 'oauth': {
      if (flags.help || rest.length === 0) {
        console.log(OAUTH_HELP);
        process.exit(0);
      }
      const [subCmd, ...subRest] = rest;
      switch (subCmd) {
        case 'bind':      return oauthCmds.oauthBind(subRest, flags);
        case 'status':    return oauthCmds.oauthStatus(subRest, flags);
        case 'unbind':    return oauthCmds.oauthUnbind(subRest, flags);
        case 'providers': return oauthCmds.oauthProviders(subRest, flags);
        default:
          console.error(JSON.stringify({ error: `unknown oauth command: ${subCmd}`, hint: 'valid commands: bind, status, unbind, providers' }));
          process.exit(1);
      }
      break;
    }

    // ── Account commands ──
    case 'register':   return regCmds.register(rest, flags);
    case 'balance':    return balanceCmds.balance(rest, flags);
    case 'usage':      return usageCmds.usage(rest, flags);
    case 'earnings':   return earningsCmds.earnings(rest, flags);
    case 'topup':      return topupCmds.topup(rest, flags);
    case 'health':     return cfgCmds.configHealth(rest, flags);

    // ── Config commands ──
    case 'config': {
      if (flags.help || rest.length === 0) {
        console.log(CONFIG_HELP);
        process.exit(0);
      }
      const [subCmd, ...subRest] = rest;
      switch (subCmd) {
        case 'show':   return cfgCmds.configShow(subRest, flags);
        case 'set':    return cfgCmds.configSet(subRest, flags);
        case 'health': return cfgCmds.configHealth(subRest, flags);
        default:
          console.error(JSON.stringify({ error: `unknown config command: ${subCmd}`, hint: 'valid commands: show, set, health' }));
          process.exit(1);
      }
      break;
    }

    default:
      console.error(JSON.stringify({ error: `unknown command: ${cmd}`, hint: 'run xapi-to --help' }));
      process.exit(1);
  }
}

withHttpSession(() => main()).catch(e => {
  console.error(JSON.stringify({ error: 'fatal', message: e.message }));
  process.exit(1);
});
