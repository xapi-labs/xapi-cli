# Agent subaccounts

Use the scoped Agent key issued by the parent for the Agent's calls. Set
`XAPI_KEY` privately or use `npx xapi-to config set apiKey=-` with stdin. Never
give the Agent the parent's key. Check the key source with `config show` and
the available balance with `balance`. A key limit can reduce the displayed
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
Zero cost does not prove a preview.
