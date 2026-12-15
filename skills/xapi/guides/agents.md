# Agent subaccounts

Use the scoped Agent key issued by the parent for the Agent's calls. Set
`XAPI_KEY` privately or use `npx xapi-to config set apiKey=-` with stdin. Never
give the Agent the parent's key. Check the key source with `config show` and
the available balance with `balance`. A key limit can reduce the displayed
amount. Only the key used for the call can read its finalized receipt with
`npx xapi-to usage <request-id>`. A permissions error calls for checking the
key's scopes, resource selection and IP allowlist with the parent.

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
- Agents cannot top up directly, enable auto-recharge or withdraw.
- Disabling blocks new calls and can be reversed by enabling the Agent.
  Existing resources may keep incurring charges. Permanent closure cannot
  be undone. Where available, check closure progress and confirm any deficit
  payment in the console. Do not retry an uncertain payment as a new one.

## Previewing an Agent's service

For a direct Agent, the parent uses **the parent's own key** with `--preview`
on discovery, schema lookup and invocation. The owner can preview its own
services. Agents cannot preview their parent or siblings. The family shares
the creator quota. A preview has zero platform cost, but upstream charges
can apply. Without the flag, Action omits previews. The flag does not pin
a revision. Calls to a published version can still be billed. See the
[provider guide](../../xapi-provider/reference/lifecycle-management.md#self-test-a-preview-service)
for an example and the console's revision selector.
