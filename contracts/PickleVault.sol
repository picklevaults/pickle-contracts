// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Minimal ERC20 interface (no external dependencies).
interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @notice A strategy that can hold vault capital and return it on request.
///         Real strategies (lending / Uniswap LP) implement this.
interface IPickleStrategy {
    function withdraw(address token, uint256 amount, address to) external;
}

/// @notice Permissionless harvest entry on yield strategies: the vault asks
///         the strategy to settle this vault's pro-rata share of accrued
///         yield. The strategy pays the caller an incentive out of the
///         yield only and sends the net amount to the vault.
interface IHarvestStrategy {
    function harvestToVault(address vault, address caller, address token)
        external returns (uint256 gross, uint256 incentive, uint256 net);
}

/// @title PickleVault
/// @notice One isolated, non-custodial vault per depositor.
///         Only the vault owner can withdraw principal or claim yield.
///         A protocol executor may deploy a capped share of capital to
///         factory-approved strategies and credit yield — but yield can only
///         be credited against real tokens already funded into the yield
///         reserve, and the executor can never withdraw to itself.
contract PickleVault {
    // ---------- Risk profiles (0 = Conservative ... 5 = Aggressive) ----------
    uint8 public immutable riskProfile;
    /// Max share of a vault's assets deployable to strategies, in basis points.
    uint16 public immutable maxStrategyBps;

    address public immutable factory;
    address public owner;          // the depositor — sole withdrawal authority
    address public executor;       // protocol strategy executor (no withdrawal rights)
    bool public depositsPaused;

    // ---------- Auto-deploy on deposit (Pickle addition) ----------
    /// Owner-chosen approved strategy that deposits try to deploy into in
    /// the same transaction. Disabled by default; a failed auto-deploy
    /// never fails the deposit (funds stay idle for executor/permissionless
    /// deploy later).
    address public autoDeployStrategy;
    bool public autoDeployEnabled;

    // ---------- Assets ----------
    /// address(0) represents native ETH.
    mapping(address => bool) public supportedAsset;
    address[] public assetList;

    // ---------- Accounting (per token) ----------
    mapping(address => uint256) public principal;      // total deposited - withdrawn (incl. deployed)
    mapping(address => uint256) public deployedTotal;  // currently inside strategies
    mapping(address => mapping(address => uint256)) public deployedIn; // per strategy
    mapping(address => uint256) public yieldReserve;   // real tokens funded to back yield
    mapping(address => uint256) public yieldAccrued;   // credited, claimable by owner
    mapping(address => uint256) public yieldClaimed;   // lifetime claimed

    // ---------- Claim schedule ----------
    enum ClaimSchedule { Manual, Weekly, Monthly }
    ClaimSchedule public claimSchedule;
    uint256 public lastClaimAt;

    // ---------- Events ----------
    event Deposited(address indexed token, uint256 amount);
    event Withdrawn(address indexed token, uint256 amount);
    event Deployed(address indexed strategy, address indexed token, uint256 amount);
    event Recalled(address indexed strategy, address indexed token, uint256 amount);
    event YieldFunded(address indexed token, uint256 amount);
    event YieldCredited(address indexed token, uint256 amount);
    event YieldClaimed(address indexed token, uint256 amount);
    event ScheduleSet(ClaimSchedule schedule);
    event ExecutorSet(address executor);
    event DepositsPausedSet(bool paused);
    event AutoDeploySet(address strategy, bool enabled);
    event AutoDeployed(address indexed strategy, address indexed token, uint256 amount);
    event AutoDeployFailed(address indexed strategy, address indexed token, uint256 amount);
    event Harvested(address indexed strategy, address indexed token, uint256 gross, uint256 incentive, uint256 net, address caller);

    // ---------- Reentrancy guard ----------
    uint256 private _locked = 1;
    modifier nonReentrant() {
        require(_locked == 1, "reentrant");
        _locked = 2;
        _;
        _locked = 1;
    }
    modifier onlyOwner() { require(msg.sender == owner, "not owner"); _; }
    modifier onlyExecutor() { require(msg.sender == executor, "not executor"); _; }
    modifier onlyFactory() { require(msg.sender == factory, "not factory"); _; }

    constructor(
        address _owner,
        address _executor,
        uint8 _riskProfile,
        uint16 _maxStrategyBps,
        address[] memory _assets
    ) {
        require(_executor != address(0), "zero executor");
        factory = msg.sender;
        owner = _owner;
        executor = _executor;
        riskProfile = _riskProfile;
        maxStrategyBps = _maxStrategyBps;
        lastClaimAt = block.timestamp;
        for (uint256 i = 0; i < _assets.length; i++) {
            _addAsset(_assets[i]);
        }
    }

    function _addAsset(address token) internal {
        if (!supportedAsset[token]) {
            supportedAsset[token] = true;
            assetList.push(token);
        }
    }

    /// Factory can extend the asset list (e.g. a new stablecoin).
    function addAsset(address token) external onlyFactory {
        _addAsset(token);
    }

    function setExecutor(address _executor) external onlyFactory {
        require(_executor != address(0), "zero executor");
        executor = _executor;
        emit ExecutorSet(_executor);
    }

    function setDepositsPaused(bool paused) external onlyFactory {
        depositsPaused = paused;
        emit DepositsPausedSet(paused);
    }

    /// Per-vault principal cap from the factory (0 = uncapped).
    function _principalCap(address token) internal view returns (uint256) {
        (bool ok, bytes memory data) = factory.staticcall(
            abi.encodeWithSignature("principalCap(address)", token)
        );
        if (!ok || data.length < 32) return 0;
        return abi.decode(data, (uint256));
    }

    /// Owner picks the auto-deploy target. Must be a factory-approved
    /// contract while enabled; disabling is always allowed.
    function setAutoDeploy(address strategy, bool enabled) external onlyOwner {
        if (enabled) {
            require(strategy.code.length > 0, "strategy not a contract");
            require(_isApprovedStrategy(strategy), "strategy not approved");
        }
        autoDeployStrategy = strategy;
        autoDeployEnabled = enabled;
        emit AutoDeploySet(strategy, enabled);
    }

    // ---------- Views ----------
    function freeBalance(address token) public view returns (uint256) {
        uint256 bal = token == address(0) ? address(this).balance : IERC20(token).balanceOf(address(this));
        // Tokens backing credited yield are reserved for the owner, not deployable principal.
        return bal > yieldReserve[token] ? bal - yieldReserve[token] : 0;
    }

    function isClaimDue() public view returns (bool) {
        if (claimSchedule == ClaimSchedule.Weekly) return block.timestamp >= lastClaimAt + 7 days;
        if (claimSchedule == ClaimSchedule.Monthly) return block.timestamp >= lastClaimAt + 30 days;
        return false; // Manual
    }

    // ---------- Deposits ----------
    function depositETH() external payable nonReentrant {
        require(!depositsPaused, "paused");
        require(supportedAsset[address(0)], "ETH not supported");
        require(msg.value > 0, "zero amount");
        uint256 cap = _principalCap(address(0));
        require(cap == 0 || principal[address(0)] + msg.value <= cap, "principal cap exceeded");
        principal[address(0)] += msg.value;
        emit Deposited(address(0), msg.value);
        _tryAutoDeploy(address(0));
    }

    function deposit(address token, uint256 amount) external nonReentrant {
        require(!depositsPaused, "paused");
        require(token != address(0), "use depositETH");
        require(supportedAsset[token], "asset not supported");
        require(amount > 0, "zero amount");
        uint256 cap = _principalCap(token);
        require(cap == 0 || principal[token] + amount <= cap, "principal cap exceeded");
        require(IERC20(token).transferFrom(msg.sender, address(this), amount), "transfer failed");
        principal[token] += amount;
        emit Deposited(token, amount);
        _tryAutoDeploy(token);
    }

    // ---------- Withdrawals (owner only — non-custodial) ----------
    function withdraw(address token, uint256 amount) external onlyOwner nonReentrant {
        require(amount > 0, "zero amount");
        uint256 withdrawable = principal[token] - deployedTotal[token];
        uint256 free = freeBalance(token);
        uint256 available = withdrawable < free ? withdrawable : free;
        require(amount <= available, "exceeds free principal (rest is deployed)");
        principal[token] -= amount;
        _send(token, owner, amount);
        emit Withdrawn(token, amount);
    }

    // ---------- Strategy deployment (executor only, capped, approved targets) ----------
    /// The factory keeps the approved-strategy registry; the vault asks it.
    function _isApprovedStrategy(address s) internal view returns (bool) {
        (bool ok, bytes memory data) = factory.staticcall(
            abi.encodeWithSignature("approvedStrategy(address)", s)
        );
        return ok && data.length >= 32 && abi.decode(data, (bool));
    }

    function _deployChecked(address strategy, address token, uint256 amount) internal {
        require(amount > 0, "zero amount");
        require(strategy.code.length > 0, "strategy not a contract");
        require(_isApprovedStrategy(strategy), "strategy not approved");
        uint256 newDeployed = deployedTotal[token] + amount;
        require(newDeployed * 10000 <= principal[token] * maxStrategyBps, "profile cap exceeded");
        require(amount <= freeBalance(token), "insufficient idle balance");
        deployedTotal[token] = newDeployed;
        deployedIn[strategy][token] += amount;
        _send(token, strategy, amount);
        emit Deployed(strategy, token, amount);
    }

    function deployToStrategy(address strategy, address token, uint256 amount)
        external onlyExecutor nonReentrant
    {
        _deployChecked(strategy, token, amount);
    }

    /// Permissionless deploy of idle principal into a factory-approved
    /// strategy, under the same profile cap. Funds can only ever go to an
    /// approved strategy contract; the owner can recall them directly.
    function deployIdle(address strategy, address token, uint256 amount) external nonReentrant {
        _deployChecked(strategy, token, amount);
    }

    /// Best-effort auto-deploy inside a deposit. Never reverts the deposit:
    /// accounting is rolled back if the send fails, and the funds stay idle.
    function _tryAutoDeploy(address token) internal {
        if (!autoDeployEnabled || autoDeployStrategy == address(0)) return;
        address strategy = autoDeployStrategy;
        if (strategy.code.length == 0 || !_isApprovedStrategy(strategy)) {
            emit AutoDeployFailed(strategy, token, 0);
            return;
        }
        uint256 maxDeployable = principal[token] * maxStrategyBps / 10000;
        if (deployedTotal[token] >= maxDeployable) return;
        uint256 amount = maxDeployable - deployedTotal[token];
        uint256 free = freeBalance(token);
        if (amount > free) amount = free;
        if (amount == 0) return;
        deployedTotal[token] += amount;
        deployedIn[strategy][token] += amount;
        bool ok;
        if (token == address(0)) {
            (ok, ) = payable(strategy).call{value: amount}("");
        } else {
            (bool callOk, bytes memory ret) = token.call(
                abi.encodeWithSignature("transfer(address,uint256)", strategy, amount)
            );
            ok = callOk && (ret.length == 0 || abi.decode(ret, (bool)));
        }
        if (!ok) {
            deployedTotal[token] -= amount;
            deployedIn[strategy][token] -= amount;
            emit AutoDeployFailed(strategy, token, amount);
            return;
        }
        emit AutoDeployed(strategy, token, amount);
        emit Deployed(strategy, token, amount);
    }

    /// Permissionless harvest: anyone may trigger settlement of this
    /// vault's pro-rata share of a strategy's accrued yield. The strategy
    /// pays the caller an incentive from the yield only; the net amount
    /// lands in this vault and is credited to the owner against the real
    /// tokens received. Principal is never touched.
    function harvest(address strategy, address token) external nonReentrant {
        require(strategy.code.length > 0, "strategy not a contract");
        require(_isApprovedStrategy(strategy), "strategy not approved");
        uint256 before = token == address(0) ? address(this).balance : IERC20(token).balanceOf(address(this));
        (uint256 gross, uint256 incentive, ) =
            IHarvestStrategy(strategy).harvestToVault(address(this), msg.sender, token);
        uint256 afterBal = token == address(0) ? address(this).balance : IERC20(token).balanceOf(address(this));
        uint256 received = afterBal > before ? afterBal - before : 0;
        require(received > 0, "nothing harvested");
        yieldReserve[token] += received;
        yieldAccrued[token] += received;
        emit Harvested(strategy, token, gross, incentive, received, msg.sender);
        emit YieldFunded(token, received);
        emit YieldCredited(token, received);
    }

    /// Recall capital from a strategy back into this vault. Callable by the
    /// executor OR the vault owner: the funds can only ever land in this
    /// vault, so an owner-triggered recall is safe, and a lost or zeroed
    /// executor key can never freeze the deployed share
    /// .
    /// Accounting is by ACTUAL received balance delta: if a strategy returns
    /// less than asked (e.g. one unit of ERC-4626 share rounding on a full
    /// Morpho recall), only what arrived is marked undeployed and the
    /// remainder stays deployed — the books can never overstate what came
    /// back (re-test of the advisory).
    function recallFromStrategy(address strategy, address token, uint256 amount)
        external nonReentrant
    {
        require(msg.sender == executor || msg.sender == owner, "not executor or owner");
        require(amount > 0, "zero amount");
        require(deployedIn[strategy][token] >= amount, "recall exceeds deployed");
        uint256 before = token == address(0) ? address(this).balance : IERC20(token).balanceOf(address(this));
        IPickleStrategy(strategy).withdraw(token, amount, address(this));
        uint256 afterBal = token == address(0) ? address(this).balance : IERC20(token).balanceOf(address(this));
        uint256 received = afterBal > before ? afterBal - before : 0;
        require(received > 0, "nothing received");
        if (received > amount) received = amount;
        deployedIn[strategy][token] -= received;
        deployedTotal[token] -= received;
        emit Recalled(strategy, token, received);
    }

    // ---------- Yield (backed by real funded tokens — never minted from thin air) ----------
    /// Executor (or anyone) funds the reserve with actual tokens from strategy returns.
    function fundYield(address token, uint256 amount) external nonReentrant {
        require(amount > 0, "zero amount");
        if (token == address(0)) revert("fund ETH yield via fundYieldETH");
        require(IERC20(token).transferFrom(msg.sender, address(this), amount), "transfer failed");
        yieldReserve[token] += amount;
        emit YieldFunded(token, amount);
    }

    function fundYieldETH() external payable {
        require(msg.value > 0, "zero amount");
        yieldReserve[address(0)] += msg.value;
        emit YieldFunded(address(0), msg.value);
    }

    /// Executor credits accrued yield to the owner, capped by the funded reserve.
    function creditYield(address token, uint256 amount) external onlyExecutor {
        require(amount > 0, "zero amount");
        require(amount <= yieldReserve[token] - _reservedForAccrued(token), "exceeds unallocated reserve");
        yieldAccrued[token] += amount;
        emit YieldCredited(token, amount);
    }

    function _reservedForAccrued(address token) internal view returns (uint256) {
        return yieldAccrued[token];
    }

    function claimYield(address token) external onlyOwner nonReentrant {
        if (claimSchedule != ClaimSchedule.Manual) {
            require(isClaimDue(), "scheduled claim not due yet");
        }
        uint256 amount = yieldAccrued[token];
        require(amount > 0, "nothing to claim");
        require(amount <= yieldReserve[token], "reserve shortfall");
        yieldAccrued[token] = 0;
        yieldReserve[token] -= amount;
        yieldClaimed[token] += amount;
        lastClaimAt = block.timestamp;
        _send(token, owner, amount);
        emit YieldClaimed(token, amount);
    }

    function setClaimSchedule(ClaimSchedule schedule) external onlyOwner {
        claimSchedule = schedule;
        lastClaimAt = block.timestamp;
        emit ScheduleSet(schedule);
    }

    // ---------- Internal send ----------
    function _send(address token, address to, uint256 amount) internal {
        if (token == address(0)) {
            (bool ok, ) = payable(to).call{value: amount}("");
            require(ok, "ETH send failed");
        } else {
            require(IERC20(token).transfer(to, amount), "token send failed");
        }
    }

    receive() external payable {}
}
