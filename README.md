# Pickle

Pickle is a non-custodial vault protocol on Robinhood Chain (chain 4663). Create your own vault, deposit ETH or USDG, and let the executor deploy capital within hard on-chain caps set by your risk profile. Anyone can trigger a harvest; nobody but you can withdraw.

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
| `MorphoStrategy` | Supplies capital to Morpho lending markets |
| `LPStrategy` | Uniswap V3 liquidity with TWAP pricing and a mint guard |
| `SimpleStrategy` | Idle baseline; holds capital without deploying it (0% yield) |

## Deployment (Robinhood Chain, chain 4663)

Deployed 2026-11-28. All four contracts are verified on Sourcify with exact matches.

| Contract | Address |
| --- | --- |
| PickleVaultFactory | `0x9afE9029b8aE5e012f8499c6b07344EB47F2f115` |
| MorphoStrategy | `0x9560D446843e01B696eA14b4B9E006c3cD71b92F` |
| LPStrategy | `0x755c2235bAd31EB709c40d8f4E9e732d0424fBe2` |
| SimpleStrategy | `0x18663A0B1CD0028C0992033d77273c47867993c1` |

Morpho and LP strategy approvals were proposed on-chain, their 2-day timelocks elapsed, and both approvals were executed on 2026-12-01. The app reads `approvedStrategy` live from the factory and never treats a strategy as approved until the chain reports it.

## Token

Pickle Vault ($PICKLE) launched 2026-12-03 on Pons, on a bonding curve on Robinhood Chain.

| Item | Value |
| --- | --- |
| Token | `0x54ef51e5750372ee59d68864b749bf539f23022c` |
| Bonding curve | `0xa5dc84797e295a7091e8009367f18495a6e10245` |
| Supply | 1,000,000,000 |
| Creator tax | 2% |
| Curve fee | 1% |
| Graduation | At 4.2 ETH raised, liquidity moves to a Uniswap v4 pool and locks permanently |

No presale, no insider allocation.

## Build

solc 0.8.39+commit.ce47f2c8 · optimizer runs 1 · viaIR · shanghai

```bash
npm install
npm run compile
```

## Status

Live on Robinhood Chain since 2026-11-28. Use at your own risk. An internal self-review by the builder is in `SELF_AUDIT.md`.

## License

MIT

