# Pickle

Pickle puts idle capital to work the moment it lands. Deposit ETH or USDG into your own vault on Robinhood Chain (4663) and the vault deploys it automatically, up to the cap set by your risk profile. Anyone can trigger a harvest; nobody but you can withdraw.

## How Pickle differs

- **Auto-deploy on deposit.** No waiting for an operator to move funds. The vault deploys on deposit, bounded by its profile cap.
- **Permissionless harvest.** Yield collection is open to anyone, so rewards never sit idle waiting for a keeper.
- **TWAP-guarded LP.** The Uniswap V3 strategy values positions from a 30-minute TWAP and blocks mints when that TWAP drifts more than 200 ticks from the 4-hour TWAP.
- **Lean by design.** Two live strategies only: Morpho lending and Uniswap LP. No staking, no perps, no restaking.

## Contracts

| Contract | Role |
| --- | --- |
| `PickleVaultFactory` | Creates per-user vaults; holds risk profiles and 2-day timelocked strategy approvals |
| `PickleVault` | One isolated vault per depositor; owner-only withdrawals |
| `MorphoStrategy` | Supplies capital to Morpho lending markets |
| `LPStrategy` | Uniswap V3 liquidity with TWAP pricing and the mint guard |
| `SimpleStrategy` | Idle baseline; holds capital without deploying it |

## Deployment (Robinhood Chain)

| Contract | Address |
| --- | --- |
| PickleVaultFactory | `0x9afE9029b8aE5e012f8499c6b07344EB47F2f115` |
| MorphoStrategy | `0x9560D446843e01B696eA14b4B9E006c3cD71b92F` |
| LPStrategy | `0x755c2235bAd31EB709c40d8f4E9e732d0424fBe2` |
| SimpleStrategy | `0x18663A0B1CD0028C0992033d77273c47867993c1` |

All four are verified on Sourcify with exact matches. Morpho and LP strategy approvals were proposed on 2026-11-28 and unlock after the timelock on 2026-11-30 at 6:10 AM UTC. Full record: `deployments/robinhood-chain.json`.

## Build

solc 0.8.39+commit.ce47f2c8 · optimizer runs 1 · viaIR · shanghai

```bash
npm install
npm run compile
```

## Status

Not yet reviewed — unaudited. Use at your own risk. An internal self-review by the builder is in `SELF_AUDIT.md`; it is not an independent audit.

## License

MIT
