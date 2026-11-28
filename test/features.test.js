// Pickle feature tests: principal cap, auto-deploy on deposit,
// permissionless deploy/harvest (Morpho + LP), TWAP guard (30m vs 4h).
// Run with: node test/features.test.js
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const solc = require('solc');
const ganache = require('ganache');
const { ethers } = require('ethers');

const MOCK_WETH = `
contract MockWETH {
    string public name = "Mock WETH";
    string public symbol = "WETH";
    uint8 public decimals = 18;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    event Transfer(address indexed from, address indexed to, uint256 amount);
    event Approval(address indexed owner, address indexed spender, uint256 amount);
    function deposit() external payable { totalSupply += msg.value; balanceOf[msg.sender] += msg.value; emit Transfer(address(0), msg.sender, msg.value); }
    function withdraw(uint256 amount) external {
        require(balanceOf[msg.sender] >= amount, "balance");
        balanceOf[msg.sender] -= amount; totalSupply -= amount;
        (bool ok, ) = payable(msg.sender).call{value: amount}("");
        require(ok, "eth out failed");
        emit Transfer(msg.sender, address(0), amount);
    }
    function approve(address spender, uint256 amount) external returns (bool) { allowance[msg.sender][spender] = amount; emit Approval(msg.sender, spender, amount); return true; }
    function transfer(address to, uint256 amount) external returns (bool) { _move(msg.sender, to, amount); return true; }
    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(allowance[from][msg.sender] >= amount, "allowance");
        allowance[from][msg.sender] -= amount;
        _move(from, to, amount);
        return true;
    }
    function _move(address from, address to, uint256 amount) internal {
        require(balanceOf[from] >= amount, "balance");
        balanceOf[from] -= amount; balanceOf[to] += amount; emit Transfer(from, to, amount);
    }
    receive() external payable {}
}
`;
const MOCK_USDG = `
contract MockUSDG {
    string public name = "Mock USDG";
    string public symbol = "USDG";
    uint8 public decimals = 6;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    event Transfer(address indexed from, address indexed to, uint256 amount);
    event Approval(address indexed owner, address indexed spender, uint256 amount);
    function mint(address to, uint256 amount) external { totalSupply += amount; balanceOf[to] += amount; emit Transfer(address(0), to, amount); }
    function approve(address spender, uint256 amount) external returns (bool) { allowance[msg.sender][spender] = amount; emit Approval(msg.sender, spender, amount); return true; }
    function transfer(address to, uint256 amount) external returns (bool) { _move(msg.sender, to, amount); return true; }
    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(allowance[from][msg.sender] >= amount, "allowance");
        allowance[from][msg.sender] -= amount;
        _move(from, to, amount);
        return true;
    }
    function _move(address from, address to, uint256 amount) internal {
        require(balanceOf[from] >= amount, "balance");
        balanceOf[from] -= amount; balanceOf[to] += amount; emit Transfer(from, to, amount);
    }
}
`;
const MOCK_V3 = `
interface IMockERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}
contract MockV3Pool {
    address public token0;
    address public token1;
    uint24 public fee;
    int24 public tickSpacing;
    address public factory;
    uint160 public sqrtPrice;
    int24 public tick;
    int24 public twapTick;
    int24 public twapLongTick;
    constructor(address _token0, address _token1, uint24 _fee, int24 _spacing, address _factory) {
        token0 = _token0; token1 = _token1; fee = _fee; tickSpacing = _spacing; factory = _factory;
    }
    function setSqrtPrice(uint160 p) external { sqrtPrice = p; }
    function setTick(int24 t) external { tick = t; }
    function setTwapTick(int24 t) external { twapTick = t; }
    function setTwapLongTick(int24 t) external { twapLongTick = t; }
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (sqrtPrice, tick, 0, 0, 0, 0, true);
    }
    function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory, uint160[] memory) {
        int56[] memory cums = new int56[](secondsAgos.length);
        uint160[] memory spl = new uint160[](secondsAgos.length);
        for (uint256 i = 0; i < secondsAgos.length; i++) {
            int24 useTick = secondsAgos[0] == 14400 ? twapLongTick : twapTick;
            cums[i] = int56(useTick) * int56(uint56(secondsAgos[0] - secondsAgos[i]));
        }
        return (cums, spl);
    }
}
contract MockV3Factory {
    address public pool;
    constructor(address _pool) { pool = _pool; }
    function getPool(address, address, uint24) external view returns (address) { return pool; }
}
contract MockNFPM {
    address public factory;
    address public WETH9;
    address public token0;
    address public token1;
    address public pool;
    uint256 public nextTokenId = 1;
    uint256 public haircut0; // test-only absolute IL haircut on decrease (token0)
    uint256 public haircut1; // test-only absolute IL haircut on decrease (token1)
    struct Position {
        uint128 liquidity;
        uint256 amount0;
        uint256 amount1;
        uint128 tokensOwed0;
        uint128 tokensOwed1;
        int24 tickLower;
        int24 tickUpper;
    }
    mapping(uint256 => Position) public positionsMap;
    constructor(address _factory, address _weth9, address _token0, address _token1, address _pool) {
        factory = _factory; WETH9 = _weth9; token0 = _token0; token1 = _token1; pool = _pool;
    }
    // Real Uniswap-style liquidity math (mirrors LPStrategy's sqrt/amount
    // formulas) so in-range positions produce decrease minimums the mock
    // can satisfy: liquidity is the min-binding side of the desired
    // amounts at the pool's current sqrt price.
    uint256 internal constant SQRT_10001_Q128 = 340299380613952818054172298683778356828;
    function _mulDiv(uint256 a, uint256 b, uint256 denominator) internal pure returns (uint256 result) {
        unchecked {
            uint256 prod0 = a * b;
            uint256 prod1;
            assembly {
                let mm := mulmod(a, b, not(0))
                prod1 := sub(sub(mm, prod0), lt(mm, prod0))
            }
            if (prod1 == 0) return prod0 / denominator;
            require(denominator > prod1, "mulDiv overflow");
            uint256 remainder;
            assembly { remainder := mulmod(a, b, denominator) }
            assembly {
                prod1 := sub(prod1, gt(remainder, prod0))
                prod0 := sub(prod0, remainder)
            }
            uint256 twos = denominator & (~denominator + 1);
            assembly {
                denominator := div(denominator, twos)
                prod0 := div(prod0, twos)
                twos := add(div(sub(0, twos), twos), 1)
            }
            prod0 |= prod1 * twos;
            uint256 inverse = (3 * denominator) ^ 2;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            result = prod0 * inverse;
        }
    }
    function _sqrtRatioAtTick(int24 tick) internal pure returns (uint160) {
        require(tick >= -887272 && tick <= 887272, "tick out of range");
        uint256 n = tick >= 0 ? uint256(int256(tick)) : uint256(int256(-tick));
        uint256 result = uint256(1) << 128;
        uint256 b = SQRT_10001_Q128;
        while (n > 0) {
            if (n & 1 == 1) result = _mulDiv(result, b, uint256(1) << 128);
            b = _mulDiv(b, b, uint256(1) << 128);
            n >>= 1;
        }
        if (tick < 0) result = _mulDiv(uint256(1) << 128, uint256(1) << 128, result);
        return uint160(result >> 32);
    }
    function _liquidityForAmount0(uint160 sqrtA, uint160 sqrtB, uint256 amount0) internal pure returns (uint256) {
        return _mulDiv(_mulDiv(amount0, sqrtA, sqrtB - sqrtA), sqrtB, uint256(1) << 96);
    }
    function _liquidityForAmount1(uint160 sqrtA, uint160 sqrtB, uint256 amount1) internal pure returns (uint256) {
        return _mulDiv(amount1, uint256(1) << 96, sqrtB - sqrtA);
    }
    function _liquidityForAmounts(uint160 sqrtP, uint160 sqrtLower, uint160 sqrtUpper, uint256 amount0, uint256 amount1) internal pure returns (uint128) {
        uint256 liq;
        if (sqrtP <= sqrtLower) {
            liq = _liquidityForAmount0(sqrtLower, sqrtUpper, amount0);
        } else if (sqrtP >= sqrtUpper) {
            liq = _liquidityForAmount1(sqrtLower, sqrtUpper, amount1);
        } else {
            uint256 l0 = _liquidityForAmount0(sqrtP, sqrtUpper, amount0);
            uint256 l1 = _liquidityForAmount1(sqrtLower, sqrtP, amount1);
            liq = l0 < l1 ? l0 : l1;
        }
        return liq > type(uint128).max ? type(uint128).max : uint128(liq);
    }
    function setHaircut(uint256 h0, uint256 h1) external { haircut0 = h0; haircut1 = h1; }
    function setFees(uint256 tokenId, uint128 o0, uint128 o1) external {
        positionsMap[tokenId].tokensOwed0 += o0;
        positionsMap[tokenId].tokensOwed1 += o1;
    }
    // Test-only: simulate a price move by making a full decrease return a
    // different token mix than was minted (the position "swapped" sides).
    mapping(uint256 => uint256) public exitMix0;
    mapping(uint256 => uint256) public exitMix1;
    mapping(uint256 => bool) public exitMixSet;
    function setExitMix(uint256 tokenId, uint256 a0, uint256 a1) external {
        exitMix0[tokenId] = a0; exitMix1[tokenId] = a1; exitMixSet[tokenId] = true;
    }
    struct MintParams {
        address token0; address token1; uint24 fee; int24 tickLower; int24 tickUpper;
        uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min;
        address recipient; uint256 deadline;
    }
    function mint(MintParams calldata p) external payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1) {
        require(IMockERC20(p.token0).transferFrom(msg.sender, address(this), p.amount0Desired), "pull0");
        require(IMockERC20(p.token1).transferFrom(msg.sender, address(this), p.amount1Desired), "pull1");
        tokenId = nextTokenId++;
        liquidity = _liquidityForAmounts(MockV3Pool(pool).sqrtPrice(), _sqrtRatioAtTick(p.tickLower), _sqrtRatioAtTick(p.tickUpper), p.amount0Desired, p.amount1Desired);
        positionsMap[tokenId] = Position({
            liquidity: liquidity, amount0: p.amount0Desired, amount1: p.amount1Desired,
            tokensOwed0: 0, tokensOwed1: 0, tickLower: p.tickLower, tickUpper: p.tickUpper
        });
        amount0 = p.amount0Desired; amount1 = p.amount1Desired;
    }
    struct CollectParams { uint256 tokenId; address recipient; uint128 amount0Max; uint128 amount1Max; }
    function collect(CollectParams calldata p) external payable returns (uint256 amount0, uint256 amount1) {
        Position storage pos = positionsMap[p.tokenId];
        amount0 = pos.tokensOwed0 < p.amount0Max ? pos.tokensOwed0 : p.amount0Max;
        amount1 = pos.tokensOwed1 < p.amount1Max ? pos.tokensOwed1 : p.amount1Max;
        pos.tokensOwed0 -= uint128(amount0);
        pos.tokensOwed1 -= uint128(amount1);
        require(IMockERC20(token0).transfer(p.recipient, amount0), "pay0");
        require(IMockERC20(token1).transfer(p.recipient, amount1), "pay1");
    }
    struct DecreaseLiquidityParams { uint256 tokenId; uint128 liquidity; uint256 amount0Min; uint256 amount1Min; uint256 deadline; }
    function decreaseLiquidity(DecreaseLiquidityParams calldata p) external payable returns (uint256 amount0, uint256 amount1) {
        Position storage pos = positionsMap[p.tokenId];
        require(p.liquidity <= pos.liquidity, "liq");
        if (p.liquidity == pos.liquidity) {
            if (exitMixSet[p.tokenId]) {
                amount0 = exitMix0[p.tokenId];
                amount1 = exitMix1[p.tokenId];
            } else {
                amount0 = pos.amount0 > haircut0 ? pos.amount0 - haircut0 : 0;
                amount1 = pos.amount1 > haircut1 ? pos.amount1 - haircut1 : 0;
            }
            pos.amount0 = 0; pos.amount1 = 0; pos.liquidity = 0;
        } else {
            amount0 = pos.amount0 * p.liquidity / pos.liquidity;
            amount1 = pos.amount1 * p.liquidity / pos.liquidity;
            pos.amount0 -= amount0; pos.amount1 -= amount1; pos.liquidity -= p.liquidity;
        }
        require(amount0 >= p.amount0Min && amount1 >= p.amount1Min, "slippage");
        pos.tokensOwed0 += uint128(amount0);
        pos.tokensOwed1 += uint128(amount1);
    }
    function burn(uint256 tokenId) external payable {
        Position storage pos = positionsMap[tokenId];
        require(pos.liquidity == 0 && pos.tokensOwed0 == 0 && pos.tokensOwed1 == 0, "not cleared");
        delete positionsMap[tokenId];
    }
    function positions(uint256 tokenId) external view returns (
        uint96 nonce, address operator, address token0_, address token1_, uint24 fee,
        int24 tickLower, int24 tickUpper, uint128 liquidity,
        uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128,
        uint128 tokensOwed0, uint128 tokensOwed1
    ) {
        Position storage pos = positionsMap[tokenId];
        return (0, address(0), token0, token1, 100, pos.tickLower, pos.tickUpper, pos.liquidity, 0, 0, pos.tokensOwed0, pos.tokensOwed1);
    }
    receive() external payable {}
}
contract MockLPRouter {
    address public immutable weth;
    address public immutable usdg;
    uint256 public rate = 1660 ether; // USDG per 1 WETH, scaled 1e18
    constructor(address _weth, address _usdg) { weth = _weth; usdg = _usdg; }
    function setRate(uint256 _rate) external { rate = _rate; }
    struct ExactInputSingleParams {
        address tokenIn; address tokenOut; uint24 fee; address recipient;
        uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96;
    }
    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256 amountOut) {
        if (p.tokenIn == weth) {
            require(p.tokenOut == usdg, "pair");
            amountOut = p.amountIn * rate / 1e18 / 1e12;
        } else {
            require(p.tokenIn == usdg && p.tokenOut == weth, "pair");
            amountOut = p.amountIn * 1e12 * 1e18 / rate;
        }
        require(amountOut >= p.amountOutMinimum, "slippage");
        require(IMockERC20(p.tokenIn).transferFrom(msg.sender, address(this), p.amountIn), "in failed");
        require(IMockERC20(p.tokenOut).transfer(p.recipient, amountOut), "out failed");
    }
    receive() external payable {}
}
`;
const MOCK_MORPHO = `
contract MockMorphoVault {
    MockUSDG public immutable assetToken;
    uint256 public rate = 1e18; // assets per 1e18 shares, scaled 1e18
    mapping(address => uint256) public balanceOf; // shares
    constructor(address _asset) { assetToken = MockUSDG(_asset); }
    function setRate(uint256 _rate) external { rate = _rate; }
    function asset() external view returns (address) { return address(assetToken); }
    function totalAssets() external view returns (uint256) { return assetToken.balanceOf(address(this)); }
    function convertToAssets(uint256 shares) public view returns (uint256) { return shares * rate / 1e18; }
    function deposit(uint256 assets, address receiver) external returns (uint256 shares) {
        require(assetToken.transferFrom(msg.sender, address(this), assets), "pull failed");
        shares = assets * 1e18 / rate;
        balanceOf[receiver] += shares;
    }
    function withdraw(uint256 assets, address receiver, address owner) external returns (uint256 shares) {
        shares = (assets * 1e18 + rate - 1) / rate;
        require(balanceOf[owner] >= shares, "shares");
        balanceOf[owner] -= shares;
        require(assetToken.transfer(receiver, assets), "pay failed");
    }
    function redeem(uint256 shares, address receiver, address owner) external returns (uint256 assets) {
        require(balanceOf[owner] >= shares, "shares");
        balanceOf[owner] -= shares;
        assets = shares * rate / 1e18;
        require(assetToken.transfer(receiver, assets), "pay failed");
    }
}
`;
const MOCK_REVERTING = `
contract RevertingStrategy {
    function withdraw(address, uint256, address) external {}
    function balanceOf(address) external pure returns (uint256) { return 0; }
    receive() external payable { revert("no eth"); }
}
`;

function compileAll() {
  const files = ['PickleVault.sol', 'PickleVaultFactory.sol', 'SimpleStrategy.sol', 'MorphoStrategy.sol', 'LPStrategy.sol'];
  const sources = {};
  for (const f of files) sources[f] = { content: fs.readFileSync(path.join(__dirname, '..', 'contracts', f), 'utf8') };
  const hdr = '// SPDX-License-Identifier: MIT\npragma solidity ^0.8.24;\n';
  sources['MockWETH.sol'] = { content: hdr + MOCK_WETH };
  sources['MockUSDG.sol'] = { content: hdr + MOCK_USDG };
  sources['MockV3.sol'] = { content: hdr + MOCK_V3 };
  sources['MockMorphoVault.sol'] = { content: hdr + 'import "./MockUSDG.sol";\n' + MOCK_MORPHO };
  sources['RevertingStrategy.sol'] = { content: hdr + MOCK_REVERTING };
  const input = { language: 'Solidity', sources, settings: { optimizer: { enabled: true, runs: 1 }, viaIR: true, evmVersion: 'shanghai', outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } } } };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((e) => e.severity === 'error');
  assert.strictEqual(errors.length, 0, 'compile errors: ' + JSON.stringify(errors));
  const artifacts = {};
  for (const contracts of Object.values(out.contracts)) for (const [name, c] of Object.entries(contracts)) artifacts[name] = { abi: c.abi, bytecode: c.evm.bytecode.object };
  return artifacts;
}

async function expectRevertReason(rpcUrl, contract, from, method, args, needle, value) {
  const tx = { from, to: await contract.getAddress(), data: contract.interface.encodeFunctionData(method, args) };
  if (value) tx.value = '0x' + BigInt(value).toString(16);
  const res = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [tx, 'latest'] }) });
  const j = await res.json();
  assert.ok(j.error, method + ' should revert but the call succeeded');
  const text = JSON.stringify(j.error);
  assert.ok(text.includes(needle), 'revert should mention "' + needle + '", got: ' + text.slice(0, 300));
}

const U = (n) => BigInt(n) * 1000000n;
const e18 = (s) => ethers.parseEther(s);
const ETH = ethers.ZeroAddress;

async function main() {
  const artifacts = compileAll();
  console.log('ok - contracts + mocks compile (solc 0.8.24, optimizer 1)');
  const server = ganache.server({ logging: { quiet: true } });
  await server.listen(0);
  const rpcUrl = 'http://127.0.0.1:' + server.address().port;
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const admin = await provider.getSigner(0);
  const executor = await provider.getSigner(1);
  const user = await provider.getSigner(2);
  const stranger = await provider.getSigner(3);
  const harvester = await provider.getSigner(4);
  const [adminAddr, executorAddr, userAddr, strangerAddr, harvesterAddr] = await Promise.all([admin, executor, user, stranger, harvester].map((s) => s.getAddress()));
  const deploy = async (name, signer, ...args) => { const f = new ethers.ContractFactory(artifacts[name].abi, artifacts[name].bytecode, signer); const c = await f.deploy(...args); await c.waitForDeployment(); return c; };
  const send = async (txPromise) => { const tx = await txPromise; return tx.wait(); };
  const advance = async (s) => { await provider.send('evm_increaseTime', [s]); await provider.send('evm_mine', []); };

  const weth = await deploy('MockWETH', admin); const wethAddr = await weth.getAddress();
  const usdg = await deploy('MockUSDG', admin); const usdgAddr = await usdg.getAddress();
  const morpho = await deploy('MockMorphoVault', admin, usdgAddr); const morphoAddr = await morpho.getAddress();
  const v3factory = await deploy('MockV3Factory', admin, ETH); const v3factoryAddr = await v3factory.getAddress();
  const pool = await deploy('MockV3Pool', admin, wethAddr, usdgAddr, 100, 1, v3factoryAddr); const poolAddr = await pool.getAddress();
  await send(pool.connect(admin).setSqrtPrice(2n ** 96n));
  await send(pool.connect(admin).setTick(0));
  await send(pool.connect(admin).setTwapTick(0));
  await send(pool.connect(admin).setTwapLongTick(0));
  const nfpm = await deploy('MockNFPM', admin, v3factoryAddr, wethAddr, wethAddr, usdgAddr, poolAddr); const nfpmAddr = await nfpm.getAddress();
  const router = await deploy('MockLPRouter', admin, wethAddr, usdgAddr); const routerAddr = await router.getAddress();
  await send(router.connect(admin).setRate(10n ** 30n));
  await send(weth.connect(admin).deposit({ value: e18('10') }));
  await send(weth.connect(admin).transfer(nfpmAddr, e18('1')));
  await send(usdg.connect(admin).mint(nfpmAddr, U(1000000)));

  const factory = await deploy('PickleVaultFactory', admin, executorAddr, ETH, usdgAddr, ETH);
  const factoryAddr = await factory.getAddress();
  const simple = await deploy('SimpleStrategy', admin, factoryAddr); const simpleAddr = await simple.getAddress();
  const morphoStrategy = await deploy('MorphoStrategy', admin, factoryAddr, adminAddr, executorAddr, morphoAddr, usdgAddr); const morphoStrategyAddr = await morphoStrategy.getAddress();
  const lp = await deploy('LPStrategy', admin, factoryAddr, adminAddr, executorAddr, wethAddr, usdgAddr, poolAddr, nfpmAddr, routerAddr, 100); const lpAddr = await lp.getAddress();
  const reverting = await deploy('RevertingStrategy', admin); const revertingAddr = await reverting.getAddress();

  // ---- Principal cap: modest default (1 ETH per vault) ----
  assert.strictEqual(await factory.principalCap(ETH), e18('1'));
  assert.strictEqual(await factory.principalCap(usdgAddr), U(100));
  await send(factory.connect(user).createVault(5));
  const capVaultAddr = await factory.vaultsOf(userAddr, 0);
  const capVault = new ethers.Contract(capVaultAddr, artifacts.PickleVault.abi, provider);
  await send(capVault.connect(user).depositETH({ value: e18('1') }));
  await expectRevertReason(rpcUrl, capVault, userAddr, 'depositETH', [], 'principal cap exceeded', e18('0.1'));
  console.log('ok - principal cap: default 1 ETH enforced per vault');

  // Approvals + cap raise behind the 2-day timelock.
  for (const s of [simpleAddr, morphoStrategyAddr, lpAddr, revertingAddr]) await send(factory.connect(admin).proposeStrategy(s));
  await send(factory.connect(admin).proposePrincipalCap(ETH, ethers.MaxUint256));
  await send(factory.connect(admin).proposePrincipalCap(usdgAddr, ethers.MaxUint256));
  await advance(2 * 24 * 3600 + 1);
  for (const s of [simpleAddr, morphoStrategyAddr, lpAddr, revertingAddr]) await send(factory.connect(admin).executeStrategyApproval(s));
  await send(factory.connect(admin).executePrincipalCap(ETH));
  await send(factory.connect(admin).executePrincipalCap(usdgAddr));
  console.log('ok - strategies approved; principal caps raised after timelock');

  const newVault = async () => {
    const n = await factory.vaultsOfCount(userAddr);
    await send(factory.connect(user).createVault(5));
    const a = await factory.vaultsOf(userAddr, n);
    return new ethers.Contract(a, artifacts.PickleVault.abi, provider);
  };

  // ---- Auto-deploy on deposit ----
  const vaultA = await newVault(); const vaultAAddr = await vaultA.getAddress();
  await expectRevertReason(rpcUrl, vaultA, strangerAddr, 'setAutoDeploy', [simpleAddr, true], 'not owner');
  await send(vaultA.connect(user).setAutoDeploy(simpleAddr, true));
  await send(vaultA.connect(user).depositETH({ value: e18('1') }));
  assert.strictEqual(await vaultA.deployedTotal(ETH), e18('0.95'));
  assert.strictEqual(await provider.getBalance(simpleAddr), e18('0.95'));
  assert.strictEqual(await provider.getBalance(vaultAAddr), e18('0.05'));
  console.log('ok - auto-deploy: deposit deployed 95% to approved strategy in same tx');

  const vaultB = await newVault();
  await send(vaultB.connect(user).depositETH({ value: e18('1') }));
  assert.strictEqual(await vaultB.deployedTotal(ETH), 0n);
  await send(vaultB.connect(stranger).deployIdle(simpleAddr, ETH, e18('0.5')));
  assert.strictEqual(await vaultB.deployedTotal(ETH), e18('0.5'));
  console.log('ok - permissionless deployIdle: stranger deployed idle funds under cap');

  const vaultC = await newVault(); const vaultCAddr = await vaultC.getAddress();
  await send(vaultC.connect(user).setAutoDeploy(revertingAddr, true));
  await send(vaultC.connect(user).depositETH({ value: e18('1') }));
  assert.strictEqual(await vaultC.deployedTotal(ETH), 0n);
  assert.strictEqual(await provider.getBalance(vaultCAddr), e18('1'));
  console.log('ok - auto-deploy failure (reverting strategy) does not fail the deposit');

  // ---- Permissionless harvest: Morpho ----
  const vaultD = await newVault(); const vaultDAddr = await vaultD.getAddress();
  await send(usdg.connect(admin).mint(userAddr, U(1000)));
  await send(usdg.connect(user).approve(vaultDAddr, U(1000)));
  await send(vaultD.connect(user).deposit(usdgAddr, U(1000)));
  await send(vaultD.connect(executor).deployToStrategy(morphoStrategyAddr, usdgAddr, U(800)));
  await send(morphoStrategy.connect(executor).supply());
  await send(morpho.connect(admin).setRate(1050000000000000000n)); // +5%
  assert.strictEqual(await morphoStrategy.accruedYield(), U(40));
  await send(morphoStrategy.connect(admin).setHarvestParams(100, 5000000, U(1000)));
  await expectRevertReason(rpcUrl, vaultD, strangerAddr, 'harvest', [morphoStrategyAddr, usdgAddr], 'below min harvest');
  await send(morphoStrategy.connect(admin).setHarvestParams(100, 5000000, 1000));
  const strangerUsdgBefore = await usdg.balanceOf(strangerAddr);
  await send(vaultD.connect(stranger).harvest(morphoStrategyAddr, usdgAddr));
  assert.strictEqual((await usdg.balanceOf(strangerAddr)) - strangerUsdgBefore, U(0) + 400000n); // 1% of 40 USDG
  assert.strictEqual(await vaultD.yieldAccrued(usdgAddr), 39600000n); // 39.6 USDG net
  assert.strictEqual(await vaultD.principal(usdgAddr), U(1000));
  assert.strictEqual(await morphoStrategy.suppliedPrincipal(), U(800));
  assert.strictEqual(await morphoStrategy.accruedYield(), 0n);
  await send(vaultD.connect(user).claimYield(usdgAddr));
  assert.strictEqual(await usdg.balanceOf(userAddr), 39600000n);
  await expectRevertReason(rpcUrl, vaultD, strangerAddr, 'withdraw', [usdgAddr, U(1)], 'not owner');
  console.log('ok - Morpho harvest: stranger earned 1% incentive from yield only; net credited; principal untouched');

  // ---- TWAP guard + LP harvest ----
  const vaultE = await newVault(); const vaultEAddr = await vaultE.getAddress();
  await send(vaultE.connect(user).depositETH({ value: e18('10') }));
  await send(usdg.connect(admin).mint(userAddr, U(2000000000000)));
  await send(usdg.connect(user).approve(vaultEAddr, U(2000000000000)));
  await send(vaultE.connect(user).deposit(usdgAddr, U(2000000000000)));
  await send(vaultE.connect(executor).deployToStrategy(lpAddr, ETH, e18('5')));
  await send(vaultE.connect(executor).deployToStrategy(lpAddr, usdgAddr, U(1000000000000)));
  await send(pool.connect(admin).setTwapLongTick(300));
  const ticks = await lp.twapTicks();
  assert.strictEqual(ticks[2], 300n);
  await expectRevertReason(rpcUrl, lp, executorAddr, 'mint', [-100, 100, e18('1'), U(1000000000000), e18('0.995'), U(995000000000)], 'TWAP guard deviation');
  await expectRevertReason(rpcUrl, lp, adminAddr, 'setTwapGuard', [1001], 'guard');
  await expectRevertReason(rpcUrl, lp, strangerAddr, 'setTwapGuard', [100], 'not admin');
  await send(pool.connect(admin).setTwapLongTick(100));
  await send(lp.connect(executor).mint(-100, 100, e18('1'), U(1000000000000), e18('0.995'), U(995000000000)));
  const tokenId = await lp.tokenId();
  assert.ok(tokenId > 0n);
  console.log('ok - TWAP guard: mint reverts at 300 tick 30m/4h deviation, passes at 100; setter bounded + admin-only');

  await send(nfpm.connect(admin).setFees(tokenId, e18('0.01'), U(1000)));
  const strangerUsdgBefore2 = await usdg.balanceOf(strangerAddr);
  await send(vaultE.connect(stranger).harvest(lpAddr, usdgAddr));
  assert.strictEqual((await usdg.balanceOf(strangerAddr)) - strangerUsdgBefore2, 5000000n); // 1% of 1000 USDG = 10, capped at 5 USDG
  assert.strictEqual(await vaultE.yieldAccrued(usdgAddr), U(995));
  assert.strictEqual(await lp.feeBalance1(), 0n);
  assert.strictEqual(await vaultE.principal(usdgAddr), U(2000000000000));
  console.log('ok - LP harvest (USDG): fees collected + settled pro-rata; incentive from fees only');

  const harvesterEthBefore = await provider.getBalance(harvesterAddr);
  const hReceipt = await send(vaultE.connect(harvester).harvest(lpAddr, ETH));
  const gasCost = hReceipt.gasUsed * hReceipt.gasPrice;
  const harvesterEthAfter = await provider.getBalance(harvesterAddr);
  assert.strictEqual(harvesterEthAfter - harvesterEthBefore + gasCost, e18('0.0001')); // 1% of 0.01 ETH
  assert.strictEqual(await vaultE.yieldAccrued(ETH), e18('0.0099'));
  assert.strictEqual(await lp.feeBalance0(), 0n);
  assert.strictEqual(await vaultE.principal(ETH), e18('10'));
  console.log('ok - LP harvest (ETH): incentive paid in ETH from fees; net credited; principal untouched');

  await server.close();
  console.log('\nALL FEATURE TESTS PASSED');
}

main().catch((e) => { console.error(e); process.exit(1); });
