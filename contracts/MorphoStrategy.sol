// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20M {
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
}

/// @notice Minimal ERC-4626 interface for the Morpho vault.
interface IMorphoVault {
    function deposit(uint256 assets, address receiver) external returns (uint256 shares);
    function withdraw(uint256 assets, address receiver, address owner) external returns (uint256 shares);
    function redeem(uint256 shares, address receiver, address owner) external returns (uint256 assets);
    function balanceOf(address account) external view returns (uint256);
    function convertToAssets(uint256 shares) external view returns (uint256);
}

interface IVaultRegistryM {
    function isVault(address account) external view returns (bool);
}

interface IPickleVaultM {
    function deployedIn(address strategy, address token) external view returns (uint256);
}

/// @title MorphoStrategy
/// @notice Lending strategy for Pickle vaults: the base engine. USDG that
///         vaults deploy here is supplied into the Steakhouse USDG vault on
///         Morpho (Robinhood Chain), an ERC-4626 Morpho Vault V2 curated by
///         Steakhouse Financial, and earns the lending rate borrowers pay.
///
///         How it fits the vault architecture:
///         - Vaults deploy capital here exactly like SimpleStrategy
///           (deployToStrategy sends USDG; recall calls withdraw()).
///         - Deployed USDG first sits idle in this contract. The executor
///           calls supply() to sweep the idle balance into Morpho; interest
///           then accrues inside the Morpho share price.
///         - Recall pays idle USDG first and redeems only the shortfall
///           from Morpho, so ordinary withdrawals rarely touch the position.
///         - This contract never credits yield itself. The executor reads
///           accruedYield(), collects that amount with collectYield() into
///           its own wallet, and settles it into each vault's yield reserve
///           via vault.fundYield, pro-rata from the vaults' deployedIn
///           figures — the same settlement pattern as LPStrategy, so the
///           vault rule "yield only against real funded tokens" holds.
///         - The Morpho position is pooled across vaults by necessity (one
///           strategy contract); per-vault accounting stays in the vaults.
///
/// @dev    Accounting: suppliedPrincipal is the USDG cost basis inside
///         Morpho. It rises by the swept amount in supply(), falls by the
///         redeemed amount when a recall dips into the position, and is
///         untouched by collectYield() — so accruedYield() is always
///         position value minus cost basis, never principal.
///         Recall caveat: if the Morpho vault itself cannot source the
///         liquidity (assets fully lent out), the redemption reverts and
///         the recall reverts with it; the executor retries once liquidity
///         returns. The idle buffer is an operational parameter.
///         Rounding: a recall that needs the whole position redeems ALL
///         shares instead of withdrawing an asset amount — ERC-4626
///         withdraw() rounds the share burn up and can revert by one share
///         right after supply() (re-test of the advisory). The vault
///         accounts recalls by actual received delta, so a one-unit
///         rounding remainder stays deployed instead of breaking the books.
///         Executor rotation is timelocked and admin transfer is two-step,
///         matching the factory (re-test of the advisory).
contract MorphoStrategy {
    address public immutable factory;
    address public immutable usdg;        // USDG on Robinhood Chain
    address public immutable morphoVault; // Steakhouse USDG vault (ERC-4626)
    address public admin;                 // protocol admin (roles, pause)
    address public executor;              // strategy executor (supply, yield)
    bool public supplyPaused;             // blocks supply() only
    uint256 public suppliedPrincipal;     // USDG cost basis inside Morpho

    // Permissionless harvest parameters (Pickle addition). The caller
    // incentive comes only out of accrued yield, never principal.
    uint256 public harvestIncentiveBps = 100;      // 1% of harvested yield
    uint256 public harvestIncentiveCap = 5_000_000; // max 5 USDG per harvest
    uint256 public minHarvest = 1000;               // min 0.001 USDG gross
    // Cumulative harvest accounting: sequential harvests by different
    // vaults must not under-pay later vaults. Entitlement is computed
    // against yield accrued over the strategy's lifetime (current
    // accrued + everything already taken), minus what this vault took.
    mapping(address => uint256) public yieldTakenBy;
    uint256 public totalYieldTaken;

    /// Delay between proposing an executor rotation and executing it.
    uint256 public constant TIMELOCK_DELAY = 2 days;
    /// Pending executor rotation (timelocked).
    address public pendingExecutor;
    uint256 public executorEta;
    /// Pending admin transfer (two-step: the new admin must accept).
    address public pendingAdmin;

    event Supplied(uint256 amount, uint256 shares);
    event YieldCollected(uint256 amount, address indexed to);
    event AdminSet(address admin);
    event AdminProposed(address admin);
    event AdminProposalCancelled(address admin);
    event ExecutorSet(address executor);
    event ExecutorProposed(address executor, uint256 eta);
    event ExecutorProposalCancelled(address executor);
    event SupplyPausedSet(bool paused);
    event Harvested(address indexed vault, address indexed caller, uint256 gross, uint256 incentive, uint256 net);
    event HarvestParamsSet(uint256 incentiveBps, uint256 incentiveCap, uint256 minHarvest);

    modifier onlyAdmin() { require(msg.sender == admin, "not admin"); _; }
    modifier onlyExecutor() { require(msg.sender == executor, "not executor"); _; }

    constructor(
        address _factory,
        address _admin,
        address _executor,
        address _morphoVault,
        address _usdg
    ) {
        factory = _factory;
        admin = _admin;
        executor = _executor;
        morphoVault = _morphoVault;
        usdg = _usdg;
    }

    // ---------- Admin ----------
    /// Propose rotating the executor. Execution waits out the timelock, so
    /// the admin can never become the executor instantly.
    function proposeExecutor(address _executor) external onlyAdmin {
        require(_executor != address(0), "zero executor");
        require(executorEta == 0, "already proposed");
        pendingExecutor = _executor;
        executorEta = block.timestamp + TIMELOCK_DELAY;
        emit ExecutorProposed(_executor, executorEta);
    }

    /// Execute a proposed executor rotation once the timelock has elapsed.
    function executeExecutor() external onlyAdmin {
        require(executorEta != 0, "not proposed");
        require(block.timestamp >= executorEta, "timelock not elapsed");
        executor = pendingExecutor;
        delete pendingExecutor;
        delete executorEta;
        emit ExecutorSet(executor);
    }

    /// Cancel a pending executor rotation before it executes.
    function cancelExecutorProposal() external onlyAdmin {
        require(executorEta != 0, "not proposed");
        address cancelled = pendingExecutor;
        delete pendingExecutor;
        delete executorEta;
        emit ExecutorProposalCancelled(cancelled);
    }

    /// Propose a new admin. The transfer completes only when the new admin
    /// accepts, so a wrong address can never brick the role.
    function proposeAdmin(address _admin) external onlyAdmin {
        require(_admin != address(0), "zero admin");
        pendingAdmin = _admin;
        emit AdminProposed(_admin);
    }

    /// Accept a proposed admin transfer (callable only by the pending admin).
    function acceptAdmin() external {
        require(msg.sender == pendingAdmin, "not pending admin");
        admin = pendingAdmin;
        delete pendingAdmin;
        emit AdminSet(admin);
    }

    /// Cancel a pending admin transfer. Reverts when nothing is pending.
    function cancelAdminProposal() external onlyAdmin {
        require(pendingAdmin != address(0), "not proposed");
        address cancelled = pendingAdmin;
        delete pendingAdmin;
        emit AdminProposalCancelled(cancelled);
    }

    function setSupplyPaused(bool paused) external onlyAdmin {
        supplyPaused = paused;
        emit SupplyPausedSet(paused);
    }

    function setHarvestParams(uint256 incentiveBps, uint256 incentiveCap, uint256 _minHarvest) external onlyAdmin {
        require(incentiveBps <= 500, "incentive too high");
        harvestIncentiveBps = incentiveBps;
        harvestIncentiveCap = incentiveCap;
        minHarvest = _minHarvest;
        emit HarvestParamsSet(incentiveBps, incentiveCap, _minHarvest);
    }

    // ---------- Supply (executor only) ----------
    /// Sweep this contract's whole idle USDG balance into the Morpho vault.
    function supply() external onlyExecutor returns (uint256 sharesOut) {
        require(!supplyPaused, "supply paused");
        uint256 amount = IERC20M(usdg).balanceOf(address(this));
        require(amount > 0, "nothing to supply");
        require(IERC20M(usdg).approve(morphoVault, amount), "approve failed");
        sharesOut = IMorphoVault(morphoVault).deposit(amount, address(this));
        suppliedPrincipal += amount;
        emit Supplied(amount, sharesOut);
    }

    // ---------- Vault recall (same guard pattern as SimpleStrategy) ----------
    /// Called by a PickleVault to recall capital. `to` must be the caller vault.
    /// USDG pays from the idle balance first and redeems only the shortfall
    /// from Morpho. Other assets (incl. ETH) pay from idle balance only.
    function withdraw(address token, uint256 amount, address to) external {
        require(IVaultRegistryM(factory).isVault(msg.sender), "caller not a vault");
        require(to == msg.sender, "recall only to the vault itself");
        if (token == usdg) {
            uint256 idle = IERC20M(usdg).balanceOf(address(this));
            if (idle < amount) {
                uint256 need = amount - idle;
                if (need >= positionValue()) {
                    // Full exit: redeem every share. withdraw(assets) would
                    // round the share burn up and can revert by one share
                    // right after supply(); redeem(shares) cannot.
                    IMorphoVault(morphoVault).redeem(shares(), address(this), address(this));
                    suppliedPrincipal = 0;
                } else {
                    IMorphoVault(morphoVault).withdraw(need, address(this), address(this));
                    suppliedPrincipal = need < suppliedPrincipal ? suppliedPrincipal - need : 0;
                }
            }
            // Pay what is actually available (a full exit may land one
            // rounding unit short of `amount`); the vault accounts the
            // recall by received delta, so the books stay exact.
            uint256 available = IERC20M(usdg).balanceOf(address(this));
            uint256 pay = amount < available ? amount : available;
            require(pay > 0, "nothing to pay");
            require(IERC20M(usdg).transfer(to, pay), "token send failed");
        } else if (token == address(0)) {
            (bool ok, ) = payable(to).call{value: amount}("");
            require(ok, "ETH send failed");
        } else {
            require(IERC20M(token).transfer(to, amount), "token send failed");
        }
    }

    // ---------- Yield collection (executor only, capped at real profit) ----------
    /// Redeem `amount` of accrued lending profit from Morpho to `to` (the
    /// executor wallet, which settles it into vault yield reserves).
    /// Reverts unless the amount is covered by profit above cost basis.
    function collectYield(address to, uint256 amount) external onlyExecutor {
        require(amount > 0, "zero amount");
        require(amount <= accruedYield(), "exceeds accrued yield");
        IMorphoVault(morphoVault).withdraw(amount, address(this), address(this));
        totalYieldTaken += amount;
        require(IERC20M(usdg).transfer(to, amount), "token send failed");
        emit YieldCollected(amount, to);
    }

    /// Permissionless harvest for one vault (called only by that vault via
    /// PickleVault.harvest). Settles the vault's pro-rata share of accrued
    /// Morpho profit: incentive to the caller from the yield only, net to
    /// the vault. Principal (suppliedPrincipal) is never touched.
    function harvestToVault(address vault, address caller, address token)
        external returns (uint256 gross, uint256 incentive, uint256 net)
    {
        require(msg.sender == vault, "only vault");
        require(IVaultRegistryM(factory).isVault(vault), "not a vault");
        require(token == usdg, "unsupported token");
        require(caller != address(0), "zero caller");
        uint256 accrued = accruedYield();
        require(accrued >= minHarvest, "below min harvest");
        uint256 totalPrincipal = suppliedPrincipal + IERC20M(usdg).balanceOf(address(this));
        require(totalPrincipal > 0, "no principal");
        uint256 share = IPickleVaultM(vault).deployedIn(address(this), usdg);
        require(share > 0, "vault not deployed");
        uint256 entitled = (accrued + totalYieldTaken) * share / totalPrincipal;
        uint256 taken = yieldTakenBy[vault];
        require(entitled > taken, "below min harvest");
        gross = entitled - taken;
        if (gross > accrued) gross = accrued;
        require(gross >= minHarvest, "below min harvest");
        incentive = gross * harvestIncentiveBps / 10000;
        if (incentive > harvestIncentiveCap) incentive = harvestIncentiveCap;
        require(incentive < gross, "incentive exceeds yield");
        net = gross - incentive;
        IMorphoVault(morphoVault).withdraw(gross, address(this), address(this));
        yieldTakenBy[vault] = taken + gross;
        totalYieldTaken += gross;
        if (incentive > 0) require(IERC20M(usdg).transfer(caller, incentive), "incentive failed");
        require(IERC20M(usdg).transfer(vault, net), "net failed");
        emit Harvested(vault, caller, gross, incentive, net);
    }

    // ---------- Views ----------
    /// Shares of the Morpho vault held by this strategy.
    function shares() public view returns (uint256) {
        return IMorphoVault(morphoVault).balanceOf(address(this));
    }

    /// Current USDG value of the Morpho position.
    function positionValue() public view returns (uint256) {
        return IMorphoVault(morphoVault).convertToAssets(shares());
    }

    /// Profit accrued inside Morpho above the supplied cost basis.
    function accruedYield() public view returns (uint256) {
        uint256 value = positionValue();
        return value > suppliedPrincipal ? value - suppliedPrincipal : 0;
    }

    function idleBalance(address token) external view returns (uint256) {
        return token == address(0) ? address(this).balance : IERC20M(token).balanceOf(address(this));
    }

    /// Total value this strategy holds for `token`: for USDG, idle plus the
    /// Morpho position; for anything else, the idle balance.
    function balanceOf(address token) external view returns (uint256) {
        if (token == usdg) {
            return IERC20M(usdg).balanceOf(address(this)) + positionValue();
        }
        return token == address(0) ? address(this).balance : IERC20M(token).balanceOf(address(this));
    }

    receive() external payable {}
}
