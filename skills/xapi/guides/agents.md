# Agent subaccounts

## Manage local profiles

A profile names an existing key. Saving it does not create an account or
verify remote access. The CLI stores keys in plaintext under
`~/.xapi/profiles/<name>/`. Agents sharing an OS user can read the same files.
Use 1–64 lowercase letters, digits, underscores or hyphens, starting with a
letter or digit. The names `con`, `prn`, `aux`, `nul`, `com1`–`com9` and
`lpt1`–`lpt9` are reserved.

Choose the requested operation. For add and replace, have the user enter
one key at the hidden prompt or pipe it from a secret manager on stdin.
Never put a key in an argument or ask the user to paste it into chat.

| Command | Effect |
| --- | --- |
| `xapi-to profile add research` | Save a new name. Duplicate names fail. The default stays unchanged. |
| `xapi-to profile list` | List local names, fingerprints and the shared default marker. Investigate unreadable entries before use. |
| `xapi-to profile show` | Check the effective profile, key source and fingerprint for this process. |
| `xapi-to profile show --profile research` | Check a one-command override without changing the saved default. |
| `xapi-to profile add research --replace` | Replace an existing local key and clear its cached session. Verify the new fingerprint and update any expected fingerprint in the launcher. |
| `xapi-to profile default` | Read the saved name, or `null` if unset, even when this process uses another key. |
| `xapi-to profile default research` | Set an existing profile as the shared default for future commands. |
| `xapi-to profile default --clear` | Clear the saved default. Selectors and environment keys still apply. Otherwise the CLI can use the legacy file if configured. |
| `xapi-to profile remove research` | Delete the local key and cached session. Change or clear the default first if it names this profile. Removal does not revoke the remote key. |

Use the name as a positional argument for add, remove and setting the default.
Only `profile show` accepts `--profile` among management commands. With a profile
selected, `config set` and `register` (even with `--force`) are blocked.

If a new default takes precedence or another writer changes the file while
`config set` waits for input, the save stops. Verify `xapi-to config show`
and the expected fingerprint before retrying. A linked config.json keeps
its link. Ordinary and linked files must be readable and writable, with
a writable parent directory. Even `register --force` respects these checks.
Agents with different homes can share a target and its adjacent `.xapi.lock`
directory. If it is busy, coordinate with the other writer and verify the
selected account before retrying. Never remove an active lock.
Do not unlink a managed file or clear another agent's default to force a save.

## Registration recovery

If another writer changes the saved key, link target or active default
during registration, even `--force` preserves the newer selection.
When the CLI reports that the account was created but saving
failed, do not register again. Check `xapi-to config show`. The recovery file
is private and never selected automatically. With the user's approval,
choose an unused profile name and redirect the reported file into stdin,
for example `xapi-to profile add recovered < "$RECOVERY_FILE"`. Verify the
new fingerprint with `xapi-to profile show --profile recovered` before
removing the recovery file. Never display the key or paste it into chat.
If the file could not be written, contact support with the account ID.

## Select a key per agent

Pin one profile-aware CLI executable. Older versions can ignore selectors.
Unset `XAPI_KEY` and `XAPI_API_KEY` in the agent launcher. Either conflicts
with `--profile` and `XAPI_PROFILE`. The flag overrides the environment profile.
Without either selector the order is `XAPI_KEY`, `XAPI_API_KEY`, saved default,
then `~/.xapi/config.json`. Do not switch a shared default between agents.

Set `XAPI_PROFILE=research` for that agent and run `xapi-to profile show --format json`.
Check `profile`, `source.profile` and `fingerprint` against the expected values
before acting. For a one-command override, check `xapi-to profile show --profile research`
before `xapi-to balance --profile research`. Keep the same key for receipt lookups.
Repeat the original selector, e.g. `xapi-to usage <request-id> --profile research`
or `xapi-to usage wait <request-id> --profile research`. A missing receipt
does not justify retrying the original charge.

Generate standalone examples with the same explicit selector to include a
fingerprint check. Offline `call --code` skips the saved default. Run the
example separately with `XAPI_PROFILE` unset and provide the matching
`XAPI_KEY` through a private runtime secret. Regenerate after rotation.
Stop on a mismatch, missing profile or error. If a profile changed during
entry, check its identity again before retrying. Never fall back to another key.

Use the exact flag `--profile`. Case variants and name/ID aliases such as
`--Profile` and `--profile-id` fail before a request. A profile name resolves
again on each invocation. Recheck its fingerprint after a rotation or if
someone else might have updated it between steps.

If clearing the cached session fails, the CLI leaves the saved key unchanged.
Check the current fingerprint and resolve the local cache problem before
retrying a rotation or removal. After removal, unrelated files can remain
in the local directory. Only directories with a configuration file appear
in the list. In `profile list --format table`, unreadable
entries show an error alongside the healthy entries' fingerprints.

## Funding and access

Use the scoped Agent key issued by the parent for the Agent's calls. For
single-key use without a profile, set `XAPI_KEY` privately or use
`npx xapi-to config set apiKey=-` with stdin. Never
give the Agent the parent's key. Reuse the same selector when checking the
key source and balance, for example `config show --profile research` and
`balance --profile research`. Parallel processes sharing a saved key in the
same profile and API host can reuse one login. A key limit can reduce the displayed
amount. Only the key used for the call can read its finalized receipt with
`npx xapi-to usage <request-id>`. A permissions error calls for checking the
key's scopes, resource selection and IP allowlist with the parent.

Commands use the active key. The CLI rejects `--agent` and `--agent-id`.
If the intended account is unclear, stop and confirm it with the key issuer.
Generating a payment link with `topup` does not verify account eligibility.

The parent signs in fully to **Console → Agents**. An API key session cannot
manage subaccounts. Use the existing-account option to attach an eligible
standalone virtual account. Check the destination before confirming the
permanent link. Balances, keys and history stay with the Agent. Only use
sign-in options the deployed console offers. A registration `bindUrl` alone
does not confirm attachment.

- **Fund** moves parent balance to the Agent. **Recall** returns available
  balance to the parent. Outstanding holds can reduce the amount.
- **Collect** moves the Agent's settled earnings to the parent's earnings.
  `earnings transfer` instead reinvests within the current account.
  Supply a non-empty `--idempotency-key` once and reuse it only for a retry
  of that same transfer. There is no transfer preview mode.
- Agents cannot top up directly, enable auto-recharge or withdraw.
- Disabling blocks new calls and can be reversed by enabling the Agent.
  Existing resources may keep incurring charges. Permanent closure cannot
  be undone. Where available, check closure progress and confirm any deficit
  payment in the console. Do not retry an uncertain payment as a new one.

## Previewing an Agent's service

For a direct Agent, the parent uses **the parent's own key** with `--preview`
on discovery, schema lookup and invocation. The owner can preview its own
services. Agents cannot preview their parent or siblings. The parent and its
Agents share the creator quota. A preview has zero platform cost, but the
upstream provider may charge. Without the flag, Action omits previews.

Disabling or closing an Agent also blocks the parent's preview access,
including previously saved endpoint UUIDs. After re-enabling an Agent,
rediscover the service and verify its current status and price before calling.

For a preview-only service, set `SERVICE_ID`, choose `ACTION_ID` from the
list, then set `INPUT_JSON` to match the schema returned by `get`.

```bash
npx xapi-to list --service-id "$SERVICE_ID" --preview
npx xapi-to get "$ACTION_ID" --preview
npx xapi-to call "$ACTION_ID" --preview --input "$INPUT_JSON"
```

The flag does not pin a revision. Calls to a published version can still
be billed. For a specific revision use **Agents → Services → Service preview**
in the console where available. Check the calling key's logs for the
preview label. For each ID in `billing.request_ids`, use the same key with
`npx xapi-to usage wait <request-id>` to read the final `actualCostUsd`.
Zero cost does not prove a preview. On supported Action versions, only
`billing.is_preview: true` confirms a preview in the JSON receipt. Older
versions may omit it.
