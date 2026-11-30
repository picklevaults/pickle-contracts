# Pickle

Pickle is a non-custodial vault protocol on Elysium (chain 99901). Create your own vault, deposit HYPE, and let the executor deploy capital within hard on-chain caps set by your risk profile. Anyone can trigger a harvest; nobody but you can withdraw.

Live app: https://www.picklevault.io

## How Pickle works

- **Per-user vaults.** One isolated vault contract per depositor, created from the factory. Principal withdrawals are owner-only.
- **Capped deployment.** The executor may deploy a capped share of principal into approved strategies. The cap comes from your risk profile and is enforced by the contract.
- **Permissionless harvest.** Yield collection is open to anyone, so rewards never sit idle waiting for a keeper.
- **Timelocked changes.** Strategy approvals and cap changes sit behind a 2-day timelock. The admin cannot approve a strategy or raise a cap instantly.
- **Lean by design.** No staking, no perps, no restaking. Strategies are added one at a time, proposed and timelocked in the open.

## Contracts

| Contract | Role |
| --- | --- |
| `PickleVaultFactory` | Creates per-user vaults; holds risk profiles and 2-day timelocked strategy approvals |
| `PickleVault` | One isolated vault per depositor; owner-only withdrawals |
| `SimpleStrategy` | Idle baseline; holds capital without deploying it (0% yield) |
| `MorphoStrategy` | Supplies capital to Morpho lending markets (not deployed on Elysium) |
| `LPStrategy` | Uniswap V3 liquidity with TWAP pricing and a mint guard (not deployed on Elysium) |

## Deployment (Elysium, chain 99901)

Deployed 2026-11-30. Vaults hold native HYPE at launch.

| Contract | Address |
| --- | --- |
| PickleVaultFactory | `0xd16fa18dF92b77baDae4249845E8EA07CDf5BBf4` |
| SimpleStrategy | `0xd65B669d3B6199518322c5B4d2a95bECC8131A24` |

SimpleStrategy approval was proposed on 2026-11-30 and executes after the 2-day timelock, on 2026-12-02 at 2:14 AM UTC. Yield strategies for Elysium are in development and will be proposed, timelocked, and announced before any vault capital can reach them. Full record: `deployments/elysium.json`.

## Previous deployment (Robinhood Chain, chain 4663)

The same contracts were first deployed on Robinhood Chain on 2026-11-28, verified on Sourcify with exact matches. That deployment is no longer the active one.

| Contract | Address |
| --- | --- |
| PickleVaultFactory | `0x9afE9029b8aE5e012f8499c6b07344EB47F2f115` |
| MorphoStrategy | `0x9560D446843e01B696eA14b4B9E006c3cD71b92F` |
| LPStrategy | `0x755c2235bAd31EB709c40d8f4E9e732d0424fBe2` |
| SimpleStrategy | `0x18663A0B1CD0028C0992033d77273c47867993c1` |

## Build

solc 0.8.39+commit.ce47f2c8 · optimizer runs 1 · viaIR · shanghai

```bash
npm install
npm run compile
```

## Status

Not yet reviewed. Unaudited. Use at your own risk. An internal self-review by the builder is in `SELF_AUDIT.md`; it is not an independent audit.

## License

MIT
