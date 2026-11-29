# Pickle contracts: internal self-review

Date: 2026-11-29
Scope: the five contracts in `contracts/` (PickleVaultFactory, PickleVault, MorphoStrategy, LPStrategy, SimpleStrategy), reviewed as the code deployed on Robinhood Chain (4663). Test suites in `test/` and the deployment record in `deployments/robinhood-chain.json` were read for intended behavior and addresses.

Deployed addresses under review:

| Contract | Address |
| --- | --- |
| PickleVaultFactory | 0x9afE9029b8aE5e012f8499c6b07344EB47F2f115 |
| MorphoStrategy | 0x9560D446843e01B696eA14b4B9E006c3cD71b92F |
| LPStrategy | 0x755c2235bAd31EB709c40d8f4E9e732d0424fBe2 |
| SimpleStrategy | 0x18663A0B1CD0028C0992033d77273c47867993c1 |

Admin: 0x9229618e78277d3C883CDECC58BdD720d7ED2377. Executor: 0xdD47Bb650E75D4651a6207BD87D873D6cCf5b0Db. Strategy approvals for MorphoStrategy and LPStrategy were proposed on 2026-11-28 and unlock on 2026-11-30 at 6:10 AM UTC; SimpleStrategy is not proposed.

Method: manual line-by-line review of all five sources (2,216 lines of Solidity), access-control matrix over every external/public function, invariant tracing on the accounting paths, numeric verification of the custom TWAP/sqrt-ratio math against canonical Uniswap TickMath values, and a full compile plus test run (solc 0.8.39, viaIR, shanghai; all five suites pass: vault, morpho, lp, features, predicted). Every finding below was checked for a concrete exploit path before inclusion; anything without one is listed as hardening.

Disclaimer: this is an internal self-review performed by the builder's own agent at the builder's request. It is not an independent third-party audit, it carries no assurance to depositors, and it does not replace one. The contracts remain unaudited by any independent party.

## Findings

### Critical

None found.

### High

None found. No path was found by which any party (stranger, executor, or admin) can withdraw, redirect, or destroy a vault owner's principal. The executor cannot reach principal at all: strategy withdrawals pay only the calling vault, yield collection is capped at collected fees or profit above cost basis, and every executor trade is bounded on-chain (TWAP deviation checks, 99.5% minimum-output floors, per-window volume caps).

### Medium

**M-1: Pooled harvest entitlement uses nominal deployed amounts, so yield can be diluted and misattributed between vaults.**
Locations: MorphoStrategy.sol:267 and :271 (harvestToVault), LPStrategy.sol:822 and :826 (harvestToVault).

Both strategies are pooled (one contract for all vaults) and per-vault yield entitlement is computed from each vault's nominal `deployedIn` figure against lifetime accrued yield, with no time weighting and no per-vault share price. Two concrete consequences:

(a) Morpho late-depositor dilution. `totalPrincipal` counts supplied principal plus the idle USDG balance, and entitlement is `(accrued + totalYieldTaken) * share / totalPrincipal`. Yield accrues only on the supplied position, but a vault that deploys USDG after yield has accrued (funds sit idle until the executor calls `supply()`) is credited a pro-rata share of yield it never earned. Exploit path: an attacker creates vaults (permissionless, capped at 100 USDG principal each by default, but vault count is unlimited), deposits and deploys into MorphoStrategy, immediately calls `harvest` on each vault to collect a share of previously accrued yield plus the 1% caller incentive, then recalls. The gain comes out of earlier depositors' yield. Bounded by total accrued yield; principal is not at risk.

(b) LP per-token skew after executor swaps. Entitlement per token is `share / (principal + unminted)` where `share` is the vault's nominal `deployedIn` for that token. Executor ratio swaps move real value between the ETH and USDG buckets while vaults' `deployedIn` figures stay fixed, so after swaps the sum of `deployedIn` for one token can exceed that token's actual principal. Aggregate entitlements for that token can then exceed lifetime collected fees; harvests deplete `feeBalance` first-come-first-served and later vaults revert with "below min harvest". The opposite token's fees can strand until the executor settles them through `collectYield` plus `fundYield`.

Minimal fix: replace nominal entitlement with per-vault share accounting inside each strategy (deposit mints shares at the current share price, recall burns shares, yield accrues to the share price), so entitlement is time-weighted by construction. A cheaper partial fix for (a) is to exclude idle (unsupplied) balances from both sides of the Morpho entitlement computation and snapshot entitlement at supply time; for (b), settle LP fees against position-value shares rather than per-token nominal amounts.

### Low

**L-1: Deposits into any vault are permissionless.**
Locations: PickleVault.sol:175 (depositETH), PickleVault.sol:186 (deposit).

Neither deposit function checks `msg.sender == owner`. Anyone can fund anyone else's vault. Withdrawals are owner-only, so a third-party deposit is a one-way donation and cannot be stolen back. The griefing angle is the per-vault principal cap (factory `principalCap`, defaults 1 ETH and 100 USDG): a third party can fill a victim vault's cap headroom and block the owner's own deposits until the owner withdraws the donated funds. Fix: restrict deposits to the owner, or keep the behavior and document it.

**L-2: `deposit()` credits the requested amount, not the received balance delta.**
Location: PickleVault.sol:193-194.

`principal[token] += amount` trusts `transferFrom` to have moved the full amount. A fee-on-transfer or rebasing supported asset would overstate principal, inflating deployable cap headroom and leaving a phantom remainder that can never be withdrawn (actual token movement stays fail-closed because withdrawals are also capped by real balance). The current asset set (ETH, USDG) has no transfer fee, so there is no live impact. Relatedly, the bool-return assumption means a no-return-value token would make deposits revert (availability only). Fix: measure the balance delta around `transferFrom` and credit the delta.

**L-3: The TWAP guard threshold is admin-settable instantly, without timelock.**
Location: LPStrategy.sol:397 (setTwapGuard).

Every other risk parameter (strategy approvals, profile caps, principal caps, executor rotation) sits behind the 2-day timelock. The mint guard threshold (`twapGuardMaxDeviationBps`, default 200) can be raised to 1000 or zeroed in a single admin transaction, weakening or disabling the guard with no depositor reaction window. Fix: put the setter behind the same propose/execute timelock, or make the threshold a compile-time constant.

**L-4: No loss-realization path for deployed LP capital.**
Locations: PickleVault.sol:313 (recallFromStrategy), LPStrategy.sol:1097 (withdraw).

Recalls fail closed when the position cannot cover the requested amount (impermanent loss, or the needed token's mix depleted by price movement). Partial recalls down to actual cover work, but `deployedIn` and `deployedTotal` can permanently overstate recoverable value, and the unrecoverable remainder can never be written down or withdrawn. This is a deliberate fail-closed choice, but depositors should understand it. Fix: allow the owner to recall "all recoverable" with an explicit shortfall acceptance that writes down the books, or document the behavior prominently.

**L-5: MorphoStrategy.harvestToVault makes its external call before updating its books.**
Location: MorphoStrategy.sol:281-283.

The Morpho `withdraw(gross, ...)` call happens before `yieldTakenBy` and `totalYieldTaken` are updated, which violates checks-effects-interactions in form. No live reentrancy path was found: the Morpho ERC-4626 vault and USDG expose no receiver callbacks, and the only caller path runs through PickleVault.harvest under its reentrancy lock. Flagged as hardening. Fix: compute gross, update the books, then withdraw and pay.

**L-6: `deployIdle` lets anyone deploy a vault owner's idle principal.**
Location: PickleVault.sol:242.

Any caller can move a vault's idle principal into any factory-approved strategy up to the profile cap. The owner can recall at any time and strategy-side guards bound what the capital can do once deployed, so impact is griefing: the owner must recall before withdrawing, and capital can be pushed into the LP leg at an inopportune moment. The test suite treats this as an intended feature. Fix: restrict to owner/executor, or keep and document.

### Info and hardening

**I-1: Residual NFPM allowance after mint.** LPStrategy `_mint` approves the NFPM for the full desired amounts; a mint that pulls less leaves a residual allowance. The spender is the canonical Uniswap NFPM, so risk is minimal. Consider resetting allowances to zero after mint. All other approvals in the codebase are exact-amount and fully consumed (Morpho supply, SwapRouter swaps). No unlimited approvals exist anywhere.

**I-2: MorphoStrategy constructor does no address validation.** Unlike LPStrategy, which probes pool token identity, fee tier, and NFPM factory/WETH9, MorphoStrategy accepts `_morphoVault` and `_usdg` unchecked. Deployment-time trust only; the deployed addresses are fixed and Sourcify-verified.

**I-3: Direct donations strand or dilute.** Plain ETH sent to a vault (`receive()`) or ERC20 transfers to a vault or strategy are not credited to any accounting figure. In a vault they inflate `freeBalance` but withdrawals stay capped by principal, so they can strand. In MorphoStrategy they are swept by `supply()` into `suppliedPrincipal`; in LPStrategy they count as unminted principal. Both dilute harvest entitlements (see M-1). Consider a rescue path or documentation.

**I-4: TWAP observe() availability.** Mints and swaps revert if the pool lacks observations spanning 30 minutes and 4 hours (fail closed, the safe direction). A low-cardinality pool would block mints until cardinality grows. Worth an operational check on the live pool; not a code flaw.

**I-5: Dead code path.** PickleVault.addAsset (PickleVault.sol:125) is `onlyFactory`, but the factory exposes no function that calls it. Vault asset lists are fixed at creation.

**I-6: Cost-basis dust in partial exits.** LPStrategy `_partialExit` scales `principal0`/`principal1` down by integer division on each slice; repeated partial exits drift the cost basis down by rounding dust. No value loss.

**I-7: Executor settlement trust on the collectYield path.** MorphoStrategy.collectYield (MorphoStrategy.sol:245) and LPStrategy.collectYield (LPStrategy.sol:1135) send collected yield to an executor-chosen address, and pro-rata settlement into vault yield reserves happens off-chain via `fundYield`. A compromised or careless executor can under-settle collected yield (bounded by accrued/collected yield; principal is unreachable). The permissionless harvest path settles directly on-chain and mitigates this for any vault that uses it.

## Checked and clean

The following classes were examined and no issue was found:

- **Access control.** Every external/public function was mapped to its caller set. Withdrawals and yield claims are owner-only in every vault. Strategy deployment is executor-only or permissionless-but-capped into factory-approved contracts only. Strategy `withdraw` requires a factory-registered vault caller and `to == msg.sender`, so no party can pull strategy funds to an arbitrary address. Admin functions are admin-only; admin transfer is two-step with acceptance; executor rotation is timelocked in the factory and in both strategies.
- **Timelock integrity.** Propose/execute/cancel for strategy approvals, profile caps, principal caps, and executor rotation. Execution requires a nonzero eta and elapsed delay; etas are keyed by target so the approved target cannot be swapped; strategy execution re-checks that the target is a contract; cancel clears the proposal. No early-execution path found.
- **Owner exit.** Idle principal is withdrawable at any time and withdrawals can never be paused (deposit pause is per-vault and admin-only). Owners can trigger recalls themselves, so a lost or zeroed executor key cannot freeze deployed capital. Recall accounting uses the actual received balance delta, so ERC-4626 rounding remainders stay deployed instead of breaking the books.
- **Reentrancy and CEI.** PickleVault guards all value-moving externals with a reentrancy lock and updates principal before sending. LPStrategy harvest updates fee books before ETH sends. No callback-bearing tokens are in the supported set (ETH, USDG). The one form-level CEI exception is L-5.
- **Accounting invariants.** `principal >= deployedTotal` and `deployedTotal <= principal * maxStrategyBps / 10000` hold across deposit, deploy, auto-deploy, recall, and withdraw. `yieldReserve >= yieldAccrued` holds across fund, credit, harvest, and claim; `creditYield` is capped by the unallocated reserve, so yield can only be credited against real funded tokens. Profile caps are baked into each vault at creation and are immutable thereafter.
- **TWAP guard and price math.** `_sqrtRatioAtTick` was verified numerically against canonical Uniswap TickMath reference values: exact at tick 0, off by one unit at the minimum tick, relative error around 1e-12 at working ticks for the WETH/USDG pool, far inside the 0.5% floors that consume it. TWAP tick computation rounds toward negative infinity correctly. Mint bounds (spot within 10 ticks of the 30-minute TWAP, range containing both spot and TWAP ticks, 30-minute vs 4-hour guard at 200 ticks) are enforced on-chain and cannot be loosened by executor-supplied parameters; minimum outputs are floored at 99.5% of TWAP-expected amounts for swaps and 99.5% of desired for mints. Decreases carry no deviation check by design (they return position composition, they do not trade) and recalls fail closed before touching an underfunded position.
- **Volume caps.** Swap and mint budgets are separate counters, decay linearly, and re-anchor on every accounting event including at zero, so dust trades cannot plant stale window starts and two full caps cannot fit into one second at a boundary. Worst-case executor bleed per window is bounded by cap times the 0.5% slippage floor.
- **Approvals.** Exact-amount approvals everywhere; no unlimited approvals (see I-1 for the one residual-allowance note).
- **Morpho integration.** Idle-first recall with shortfall-only redemption; full exit redeems all shares to avoid the one-share ERC-4626 rounding revert; `collectYield` is capped at position value minus cost basis; `supplyPaused` blocks supply only, never recalls.
- **LP fee/principal separation.** Fees are collected with a collect-only call and booked as yield; decrease proceeds are principal in the live token mix and are never booked as fees; `balanceOf` carries the position at cost basis and says so.
- **First-depositor and dust.** Per-vault nominal accounting with a single owner per vault; no share-price inflation surface. Dust deposits are bounded by the per-vault principal cap.
- **Denial of service.** Loops are bounded (asset list at vault creation, at most three slices per partial exit). Exits are never pausable. Permissionless harvest cannot redirect yield (net is measured by balance delta at the vault, incentive comes only out of yield, entitlement accounting prevents re-harvesting the same yield).
- **Build and tests.** Clean compile at solc 0.8.39 with viaIR; all five contract runtimes under the EIP-170 limit; all five test suites pass on a local EVM (mocks for Morpho and Uniswap).

## Not covered

- The Morpho Steakhouse USDG vault, the Uniswap V3 pool, NonfungiblePositionManager, SwapRouter02, WETH, and USDG contracts themselves. They are assumed to be the canonical deployments and correct.
- Live on-chain state beyond the deployment record: constructor arguments actually used, current admin/executor/asset configuration, and the pool's observation cardinality were not re-read from chain for this review. Bytecode identity rests on the Sourcify exact matches in the deployment record.
- Off-chain components: the executor agent, the website and front-end, and key management for the admin and executor wallets.
- Economic and MEV analysis beyond the on-chain bounds, for example the cost of sustaining a 30-minute TWAP push on the live pool or the profitability of the M-1 dilution at current TVL.
- Formal verification, property-based fuzzing, and fork testing against live Robinhood Chain state. The test suites run against mocks whose Uniswap math mirrors the strategy's own formulas, so they cannot catch a deviation from real Uniswap behavior; the sqrt-ratio check above was done independently for that reason.
- L2 sequencer timestamp behavior beyond noting that the 2-day timelock dwarfs any plausible manipulation.

## Summary

| Severity | Count |
| --- | --- |
| Critical | 0 |
| High | 0 |
| Medium | 1 |
| Low | 6 |
| Info / hardening | 7 |

Bottom line: principal safety holds up under this review. The one structural weakness is yield attribution in the pooled strategies (M-1), which can misallocate yield between vaults but cannot touch principal. Everything else is griefing-grade, admin-trust, or hardening. This remains an internal self-review, not an independent audit.
