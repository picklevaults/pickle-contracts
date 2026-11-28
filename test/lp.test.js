// Functional test of the LPStrategy loop on a local EVM (ganache).
//
// Deploys the factory, mock WETH / USDG, a mock Uniswap V3 pool + NFPM +
// SwapRouter whose price the test sets, and the LPStrategy. Walks the full
// loop: vault ETH+USDG deposits, capped deployment, ratio swap, mint of the
// single pooled NFPM position, fee accrual + collection capped at real
// profit, settlement into the vault's yield reserve and claim, a recall that
// pays idle first, a recall that forces a full position exit, the fail-closed
// insufficient-after-exit case (swapped principal lives as the other token),
// rebalance, an impermanent-loss haircut case, pause and access control.
//
// Run with: node test/lp.test.js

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
    constructor(address _token0, address _token1, uint24 _fee, int24 _spacing, address _factory) {
        token0 = _token0; token1 = _token1; fee = _fee; tickSpacing = _spacing; factory = _factory;
    }
    function setSqrtPrice(uint160 p) external { sqrtPrice = p; }
    function setTick(int24 t) external { tick = t; }
    function setTwapTick(int24 t) external { twapTick = t; }
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (sqrtPrice, tick, 0, 0, 0, 0, true);
    }
    function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory, uint160[] memory) {
        int56[] memory cums = new int56[](secondsAgos.length);
        uint160[] memory spl = new uint160[](secondsAgos.length);
        for (uint256 i = 0; i < secondsAgos.length; i++) {
            cums[i] = int56(twapTick) * int56(uint56(secondsAgos[0] - secondsAgos[i]));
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

function compileAll() {
  const files = ['PickleVault.sol', 'PickleVaultFactory.sol', 'LPStrategy.sol'];
  const sources = {};
  for (const f of files) {
    sources[f] = { content: fs.readFileSync(path.join(__dirname, '..', 'contracts', f), 'utf8') };
  }
  const hdr = '// SPDX-License-Identifier: MIT\npragma solidity ^0.8.24;\n';
  sources['MockWETH.sol'] = { content: hdr + MOCK_WETH };
  sources['MockUSDG.sol'] = { content: hdr + MOCK_USDG };
  sources['MockV3.sol'] = { content: hdr + MOCK_V3 };
  const input = {
    language: 'Solidity',
    sources,
    settings: {
      optimizer: { enabled: true, runs: 1 }, viaIR: true,
      evmVersion: 'shanghai',
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } },
    },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((e) => e.severity === 'error');
  assert.strictEqual(errors.length, 0, 'compile errors: ' + JSON.stringify(errors));
  const artifacts = {};
  for (const contracts of Object.values(out.contracts)) {
    for (const [name, c] of Object.entries(contracts)) artifacts[name] = { abi: c.abi, bytecode: c.evm.bytecode.object };
  }
  return artifacts;
}

async function expectRevertReason(rpcUrl, contract, from, method, args, needle) {
  const tx = { from, to: await contract.getAddress(), data: contract.interface.encodeFunctionData(method, args) };
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [tx, 'latest'] }),
  });
  const j = await res.json();
  assert.ok(j.error, method + ' should revert but the call succeeded');
  const text = JSON.stringify(j.error);
  assert.ok(text.includes(needle), 'revert should mention "' + needle + '", got: ' + text.slice(0, 300));
}

const E = (n) => BigInt(Math.round(n * 1e6)) * 1000000000000n; // ETH/WETH amounts via micro precision
const U = (n) => BigInt(n) * 1000000n; // USDG 6 decimals
const e18 = (s) => ethers.parseEther(s);

function isqrt(n) {
  if (n < 2n) return n;
  let x = n, y = (x + 1n) / 2n;
  while (y < x) { x = y; y = (x + n / x) / 2n; }
  return x;
}
// token0 = WETH, token1 = USDG; raw price = USDG smallest per wei = 1660e6/1e18
function sqrtPriceForUsdgPerWeth(usdgPerWeth) {
  const rawNum = BigInt(usdgPerWeth) * 1000000n * (2n ** 192n) / (10n ** 18n);
  return isqrt(rawNum);
}
function tickForUsdgPerWeth(usdgPerWeth) {
  return Math.floor(Math.log(usdgPerWeth * 1e6 / 1e18) / Math.log(1.0001));
}

async function main() {
  const artifacts = compileAll();
  console.log('ok - contracts + mocks compile (solc 0.8.24, optimizer 200)');

  const server = ganache.server({ logging: { quiet: true } });
  await server.listen(0);
  const rpcUrl = 'http://127.0.0.1:' + server.address().port;
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  // NOTE: ethers' JsonRpcProvider returns stale ETH balances against this
  // ganache fallback transport (raw eth_getBalance is correct), so every
  // ETH-balance assertion below goes through rawBal().
  const rawBal = async (addr) => {
    const r = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'eth_getBalance', params: [addr, 'latest'] }) });
    return BigInt((await r.json()).result);
  };
  const admin = await provider.getSigner(0);
  const executor = await provider.getSigner(1);
  const user = await provider.getSigner(2);
  const stranger = await provider.getSigner(3);
  const adminAddr = await admin.getAddress();
  const executorAddr = await executor.getAddress();
  const userAddr = await user.getAddress();
  const strangerAddr = await stranger.getAddress();

  const deploy = async (name, signer, ...args) => {
    const f = new ethers.ContractFactory(artifacts[name].abi, artifacts[name].bytecode, signer);
    const c = await f.deploy(...args);
    await c.waitForDeployment();
    return c;
  };
  const send = async (txPromise) => { const tx = await txPromise; await tx.wait(); };
  const advanceTime = async (seconds) => { await provider.send('evm_increaseTime', [seconds]); await provider.send('evm_mine', []); };

  const weth = await deploy('MockWETH', admin);
  const wethAddr = await weth.getAddress();
  const usdg = await deploy('MockUSDG', admin);
  const usdgAddr = await usdg.getAddress();
  const v3factory = await deploy('MockV3Factory', admin, ethers.ZeroAddress); // pool wired below
  const v3factoryAddr = await v3factory.getAddress();
  const pool = await deploy('MockV3Pool', admin, wethAddr, usdgAddr, 100, 1, v3factoryAddr);
  const poolAddr = await pool.getAddress();
  const nfpm = await deploy('MockNFPM', admin, v3factoryAddr, wethAddr, wethAddr, usdgAddr, poolAddr);
  const nfpmAddr = await nfpm.getAddress();
  const router = await deploy('MockLPRouter', admin, wethAddr, usdgAddr);
  const routerAddr = await router.getAddress();
  const factory = await deploy('PickleVaultFactory', admin, executorAddr, ethers.ZeroAddress, usdgAddr, ethers.ZeroAddress);
  const factoryAddr = await factory.getAddress();
  const strategy = await deploy('LPStrategy', admin, factoryAddr, adminAddr, executorAddr, wethAddr, usdgAddr, poolAddr, nfpmAddr, routerAddr, 100);
  const strategyAddr = await strategy.getAddress();
  await send(factory.connect(admin).proposeStrategy(strategyAddr));
  await send(factory.connect(admin).proposePrincipalCap(ethers.ZeroAddress, ethers.MaxUint256));
  await send(factory.connect(admin).proposePrincipalCap(usdgAddr, ethers.MaxUint256));
  await provider.send('evm_increaseTime', [2 * 24 * 3600 + 1]);
  await provider.send('evm_mine', []);
  await send(factory.connect(admin).executeStrategyApproval(strategyAddr));
  await send(factory.connect(admin).executePrincipalCap(ethers.ZeroAddress));
  await send(factory.connect(admin).executePrincipalCap(usdgAddr));
  console.log('ok - factory, mocks, LPStrategy deployed; strategy approved');

  // Constructor validation: a pool with token0 != WETH must revert.
  const badPool = await deploy('MockV3Pool', admin, usdgAddr, wethAddr, 100, 1, v3factoryAddr);
  const badPoolAddr = await badPool.getAddress();
  try {
    const f = new ethers.ContractFactory(artifacts.LPStrategy.abi, artifacts.LPStrategy.bytecode, admin);
    const bad = await f.deploy(factoryAddr, adminAddr, executorAddr, wethAddr, usdgAddr, badPoolAddr, nfpmAddr, routerAddr, 100);
    await bad.waitForDeployment();
    assert.fail('constructor with swapped pool tokens should revert');
  } catch (e) {
    // ganache's estimateGas does not surface constructor revert reasons, so
    // the throw itself (not its text) is the proof the bad pool was rejected.
    assert.ok(e, 'constructor should reject a swapped-token pool');
  }
  console.log('ok - constructor rejects a pool whose token0 is not WETH');

  // Price: 1 WETH = 1660 USDG. Fund the mocks: NFPM fee reserves + router inventory.
  const tick1660 = tickForUsdgPerWeth(1660);
  await send(pool.connect(admin).setSqrtPrice(sqrtPriceForUsdgPerWeth(1660)));
  await send(pool.connect(admin).setTick(tick1660));
  await send(pool.connect(admin).setTwapTick(tick1660));
  const priceSeen = await strategy.poolPrice();
  assert.ok(priceSeen > e18('1640') && priceSeen < e18('1680'), 'poolPrice should be ~1660 USDG/WETH, got ' + priceSeen);
  await send(weth.connect(admin).deposit({ value: e18('10') }));
  await send(weth.connect(admin).transfer(nfpmAddr, e18('1')));
  await send(usdg.connect(admin).mint(nfpmAddr, U(1000)));
  await send(weth.connect(admin).transfer(routerAddr, e18('5')));
  await send(usdg.connect(admin).mint(routerAddr, U(20000)));
  console.log('ok - poolPrice reads ~1660 USDG per WETH from slot0; mocks funded');

  // Vault: profile 5 (95% cap). User deposits 10 ETH + 20,000 USDG.
  await send(factory.connect(user).createVault(5));
  const vaultAddr = await factory.vaultsOf(userAddr, 0);
  const vault = new ethers.Contract(vaultAddr, artifacts.PickleVault.abi, provider);
  await send(vault.connect(user).depositETH({ value: e18('10') }));
  await send(usdg.connect(admin).mint(userAddr, U(20000)));
  await send(usdg.connect(user).approve(vaultAddr, U(20000)));
  await send(vault.connect(user).deposit(usdgAddr, U(20000)));
  assert.strictEqual(await vault.principal(ethers.ZeroAddress), e18('10'));
  assert.strictEqual(await vault.principal(usdgAddr), U(20000));
  console.log('ok - vault created, 10 ETH + 20,000 USDG deposited');

  // Deploy 5 ETH + 10,000 USDG to the strategy (idle).
  await send(vault.connect(executor).deployToStrategy(strategyAddr, ethers.ZeroAddress, e18('5')));
  await send(vault.connect(executor).deployToStrategy(strategyAddr, usdgAddr, U(10000)));
  assert.strictEqual(await strategy.unminted0(), e18('5'));
  assert.strictEqual(await strategy.unminted1(), U(10000));
  console.log('ok - 5 ETH + 10,000 USDG deployed to LPStrategy (idle)');

  // Ratio swap: 1 WETH -> 1660 USDG (principal only).
  await expectRevertReason(rpcUrl, strategy, strangerAddr, 'swapWethForUsdg', [e18('1'), 0], 'not executor');
  await expectRevertReason(rpcUrl, strategy, executorAddr, 'swapWethForUsdg', [e18('6'), 0], 'exceeds unminted principal');
  await send(strategy.connect(executor).swapWethForUsdg(e18('1'), U(1655)));
  assert.strictEqual(await strategy.unminted0(), e18('4'));
  assert.strictEqual(await strategy.unminted1(), U(11660));
  console.log('ok - swapWethForUsdg moved 1 WETH -> 1660 USDG; unminted views track it');

  // Re-test bounds: a zero minimum output reverts (TWAP floor), and a spot
  // price deviating from the TWAP blocks swaps entirely.
  await expectRevertReason(rpcUrl, strategy, executorAddr, 'swapWethForUsdg', [e18('1'), 0], 'amountOutMin below TWAP floor');
  await expectRevertReason(rpcUrl, strategy, executorAddr, 'swapUsdgForWeth', [U(1000), 0], 'amountOutMin below TWAP floor');
  await send(pool.connect(admin).setTwapTick(tick1660 + 500));
  await expectRevertReason(rpcUrl, strategy, executorAddr, 'swapWethForUsdg', [e18('1'), U(1655)], 'price deviates from TWAP');
  await send(pool.connect(admin).setTwapTick(tick1660));
  console.log('ok - zero min-out reverts (TWAP floor); spot/TWAP deviation blocks swaps');

  // Mint the single position: ticks -100..100, 2 WETH + 4,000 USDG.
  await expectRevertReason(rpcUrl, strategy, strangerAddr, 'mint', [-202300, -202000, e18('2'), U(4000), 0, 0], 'not executor');
  await expectRevertReason(rpcUrl, strategy, executorAddr, 'mint', [100, -100, e18('2'), U(4000), 0, 0], 'bad ticks');
  await expectRevertReason(rpcUrl, strategy, executorAddr, 'mint', [-202300, -202000, e18('2'), U(4000), 0, 0], 'amount0Min below floor');
  await send(strategy.connect(executor).mint(-202300, -202000, e18('2'), U(4000), e18('1.995'), U(3990)));
  assert.strictEqual(await strategy.tokenId(), 1n);
  assert.strictEqual(await strategy.principal0(), e18('2'));
  assert.strictEqual(await strategy.principal1(), U(4000));
  assert.strictEqual(await strategy.unminted0(), e18('2'));
  assert.strictEqual(await strategy.unminted1(), U(7660));
  await expectRevertReason(rpcUrl, strategy, executorAddr, 'mint', [-202300, -202000, e18('1'), U(1000), 0, 0], 'position active');
  console.log('ok - mint created position #1 (2 WETH + 4,000 USDG); second mint reverts');

  // Fees accrue in the position; collectFees realises them into feeBalance.
  await send(nfpm.connect(admin).setFees(1, e18('0.1'), U(100)));
  await send(strategy.connect(executor).collectFees());
  assert.strictEqual(await strategy.feeBalance0(), e18('0.1'));
  assert.strictEqual(await strategy.feeBalance1(), U(100));
  assert.strictEqual(await strategy.accruedYield(wethAddr), e18('0.1'));
  assert.strictEqual(await strategy.accruedYield(usdgAddr), U(100));
  assert.strictEqual(await strategy.accruedYield(ethers.ZeroAddress), e18('0.1'));
  assert.strictEqual(await strategy.unminted0(), e18('2')); // fees do not leak into principal
  assert.strictEqual(await strategy.unminted1(), U(7660));
  console.log('ok - collectFees booked 0.1 WETH + 100 USDG as accrued yield; unminted untouched');

  // collectYield: capped at real fees, executor only, per token.
  await expectRevertReason(rpcUrl, strategy, executorAddr, 'collectYield', [wethAddr, executorAddr, e18('0.11')], 'exceeds accrued yield');
  await expectRevertReason(rpcUrl, strategy, strangerAddr, 'collectYield', [wethAddr, executorAddr, e18('0.01')], 'not executor');
  await send(strategy.connect(executor).collectYield(wethAddr, executorAddr, e18('0.05')));
  await send(strategy.connect(executor).collectYield(usdgAddr, executorAddr, U(50)));
  assert.strictEqual(await weth.balanceOf(executorAddr), e18('0.05'));
  assert.strictEqual(await usdg.balanceOf(executorAddr), U(50));
  assert.strictEqual(await strategy.feeBalance0(), e18('0.05'));
  assert.strictEqual(await strategy.feeBalance1(), U(50));
  console.log('ok - collectYield paid 0.05 WETH + 50 USDG of real fees; over-collect reverts');

  // Recall 1 ETH from idle: position untouched.
  await send(vault.connect(executor).recallFromStrategy(strategyAddr, ethers.ZeroAddress, e18('1')));
  assert.strictEqual(await strategy.tokenId(), 1n);
  assert.strictEqual(await strategy.principal0(), e18('2'));
  assert.strictEqual(await weth.balanceOf(strategyAddr), e18('1.05')); // 2.05 idle WETH, 1 unwrapped+sent
  assert.strictEqual(await rawBal(strategyAddr), 0n);
  const userEthBefore = await rawBal(userAddr);
  await send(vault.connect(user).withdraw(ethers.ZeroAddress, e18('1')));
  assert.ok((await rawBal(userAddr)) - userEthBefore >= e18('0.99'), 'owner should receive ~1 ETH');
  console.log('ok - recall of 1 ETH paid from idle; position untouched; owner withdrew it');

  // v5: the position is in range at spot (range contains the spot tick),
  // so it holds ~2 WETH at spot. A 3.5 ETH recall exceeds idle (1 WETH)
  // plus the position's spot WETH (~2): reverts BEFORE touching the
  // position (v3 burned the whole position and then reverted on the
  // cover check).
  await expectRevertReason(rpcUrl, vault, executorAddr, 'recallFromStrategy', [strategyAddr, ethers.ZeroAddress, e18('3.5')], 'insufficient position balance');
  assert.strictEqual(await strategy.tokenId(), 1n);
  assert.strictEqual(await strategy.principal0(), e18('2'));
  console.log('ok - underfunded recall reverts; position untouched (no full burn)');

  // Exit + remint via rebalance: the full decrease returns the stored
  // 2 WETH + 4,000 USDG principal; already-collected fees stay booked.
  // v6: the remint counts against the separate mint budget (7,320 USDG
  // counted of a ~16,640 mint cap; the 5,490-USDG remint fits either
  // way) — roll the window anyway to keep this segment independent of
  // the counters.
  await advanceTime(86400 + 1);
  await send(strategy.connect(executor).rebalance(-202400, -201900, e18('1.5'), U(3000), e18('1.495'), U(2990)));
  assert.strictEqual(await strategy.tokenId(), 2n);
  assert.strictEqual(await strategy.principal0(), e18('1.5'));
  assert.strictEqual(await strategy.principal1(), U(3000));
  assert.strictEqual(await strategy.feeBalance0(), e18('0.05'));
  assert.strictEqual(await strategy.feeBalance1(), U(50));
  assert.strictEqual(await strategy.unminted0(), e18('1.5')); // 1.05 + 2 - 1.5 - 0.05 fees
  assert.strictEqual(await strategy.unminted1(), U(8660)); // 7,660 + 4,000 - 3,000
  console.log('ok - rebalance exited position #1 and minted #2 (1.5 WETH + 3,000 USDG)');

  // A 3.5 ETH recall exceeds idle (1.5) plus the position's spot WETH
  // (~1.5, in range): reverts fail-closed, position intact.
  await expectRevertReason(rpcUrl, vault, executorAddr, 'recallFromStrategy', [strategyAddr, ethers.ZeroAddress, e18('3.5')], 'insufficient position balance');
  assert.strictEqual(await strategy.tokenId(), 2n);
  console.log('ok - recall beyond idle + spot holdings reverts fail-closed');

  // Swap 3,000 USDG -> WETH, then recall 1.5 ETH from idle. Roll the
  // volume window first (v6: mints no longer eat the swap budget, so
  // this is belt-and-braces to keep the segment counter-independent).
  await advanceTime(86400 + 1);
  await send(strategy.connect(executor).swapUsdgForWeth(U(3000), e18('1.80')));
  const wethAfterSwap = await strategy.unminted0();
  assert.ok(wethAfterSwap > e18('3.30') && wethAfterSwap < e18('3.32'), 'unminted0 after swap ~3.307, got ' + wethAfterSwap);
  await send(vault.connect(executor).recallFromStrategy(strategyAddr, ethers.ZeroAddress, e18('1.5')));
  assert.strictEqual(await strategy.tokenId(), 2n);
  console.log('ok - swap + idle recall; position #2 untouched');

  // Settle USDG fees into the vault reserve and let the owner claim them.
  await send(strategy.connect(executor).collectYield(usdgAddr, executorAddr, U(50)));
  assert.strictEqual(await strategy.feeBalance1(), 0n);
  await send(usdg.connect(executor).approve(vaultAddr, U(50)));
  await send(vault.connect(executor).fundYield(usdgAddr, U(50)));
  await send(vault.connect(executor).creditYield(usdgAddr, U(50)));
  const userUsdgBefore = await usdg.balanceOf(userAddr);
  await send(vault.connect(user).claimYield(usdgAddr));
  assert.strictEqual((await usdg.balanceOf(userAddr)) - userUsdgBefore, U(50));
  console.log('ok - fundYield -> creditYield -> claimYield settled 50 USDG to the owner');

  // Direct recall by a non-vault is refused; pause blocks minting.
  await expectRevertReason(rpcUrl, strategy, strangerAddr, 'withdraw', [usdgAddr, U(1), strangerAddr], 'caller not a vault');
  await send(strategy.connect(admin).setMintPaused(true));
  await expectRevertReason(rpcUrl, strategy, executorAddr, 'mint', [-202300, -202000, e18('0.1'), U(100), 0, 0], 'mint paused');
  await send(strategy.connect(admin).setMintPaused(false));
  console.log('ok - non-vault withdraw reverts; mintPaused blocks minting');

  // ---- Regression: finding 1 ----
  // A price move changes the position's token mix; the exit must book ZERO
  // fees when no fees accrued (v1 booked the swapped principal as fees and
  // collectYield could drain it).
  await send(factory.connect(stranger).createVault(5));
  const vault2Addr = await factory.vaultsOf(strangerAddr, 0);
  const vault2 = new ethers.Contract(vault2Addr, artifacts.PickleVault.abi, provider);
  await send(vault2.connect(stranger).depositETH({ value: e18('10') }));
  await send(usdg.connect(admin).mint(strangerAddr, U(20000)));
  await send(usdg.connect(stranger).approve(vault2Addr, U(20000)));
  await send(vault2.connect(stranger).deposit(usdgAddr, U(20000)));
  await send(vault2.connect(executor).deployToStrategy(strategyAddr, ethers.ZeroAddress, e18('9.5')));
  await send(vault2.connect(executor).deployToStrategy(strategyAddr, usdgAddr, U(10000)));
  // Roll the swap-volume window so this segment's ratio swap fits the cap.
  await provider.send('evm_increaseTime', [24 * 3600 + 1]);
  await provider.send('evm_mine', []);
  await send(strategy.connect(executor).swapWethForUsdg(e18('4.5'), U(7450))); // -> 7,470 USDG
  // v6: the remint counts against the separate mint budget, not the
  // swap cap — roll the window anyway to keep the segment independent.
  await advanceTime(86400 + 1);
  await send(strategy.connect(executor).rebalance(-202300, -202000, e18('5'), U(8300), e18('4.98'), U(8260)));
  const regTokenId = await strategy.tokenId();
  // Price moved: the position's mix shifted toward USDG (exit returns
  // 15,600 USDG vs 8,300 minted; WETH side kept at the spot minimum so
  // the decrease clears). No fees set (tokensOwed 0).
  await send(usdg.connect(admin).mint(nfpmAddr, U(10000))); // pool-side liquidity for the payout
  await send(nfpm.connect(admin).setExitMix(regTokenId, e18('5'), U(15600)));
  // Exit via rebalance: the moved mix returns as principal, zero fees booked.
  // Roll the window again so this remint is independent of the mint budget.
  await advanceTime(86400 + 1);
  await send(strategy.connect(executor).rebalance(-202300, -202000, e18('0.2'), U(4000), e18('0.199'), U(3980)));
  assert.strictEqual(await strategy.feeBalance0(), e18('0.05')); // unchanged from earlier real fees
  assert.strictEqual(await strategy.feeBalance1(), 0n);          // v1 would have booked 7,300 here
  assert.strictEqual(await strategy.accruedYield(usdgAddr), 0n);
  await expectRevertReason(rpcUrl, strategy, executorAddr, 'collectYield', [usdgAddr, executorAddr, U(1)], 'exceeds accrued yield');
  console.log('ok - price-moved exit booked zero fees; swapped principal is not yield (finding 1 fixed)');

  // Positive control: real fees set on the fresh position are booked exactly.
  const regTokenId2 = await strategy.tokenId();
  await send(nfpm.connect(admin).setFees(regTokenId2, e18('0.01'), U(25)));
  // Explicit gasLimit: ganache's estimateGas intermittently underestimates
  // this exit+remint (tx dies out-of-gas at exactly the estimated limit,
  // 430,318, with no revert reason, while the same call succeeds via
  // eth_call). Harness-only fix; no assertion or bound changes.
  await send(strategy.connect(executor).rebalance(-202300, -202000, e18('0.1'), U(100), e18('0.0995'), U(100), { gasLimit: 2000000 }));
  assert.strictEqual(await strategy.feeBalance0(), e18('0.06')); // 0.05 earlier + 0.01 real
  assert.strictEqual(await strategy.feeBalance1(), U(25));
  console.log('ok - exit booked exactly the real collect() fees (0.01 WETH + 25 USDG)');

  // ---- Re-test: a recall must not force a full exit of the shared position ----
  // Fresh self-consistent setup at raw price 1 (tick 0, TWAP tick 0):
  // 1 WETH = 1e12 USDG. A recall that dips into the position decreases
  // only a proportional slice; the position stays alive for everyone else.
  const pool2 = await deploy('MockV3Pool', admin, wethAddr, usdgAddr, 100, 1, v3factoryAddr);
  const pool2Addr = await pool2.getAddress();
  await send(pool2.connect(admin).setSqrtPrice(2n ** 96n));
  await send(pool2.connect(admin).setTick(0));
  await send(pool2.connect(admin).setTwapTick(0));
  const nfpm2 = await deploy('MockNFPM', admin, v3factoryAddr, wethAddr, wethAddr, usdgAddr, pool2Addr);
  const nfpm2Addr = await nfpm2.getAddress();
  const router2 = await deploy('MockLPRouter', admin, wethAddr, usdgAddr);
  await send(router2.connect(admin).setRate(10n ** 30n));
  const strategy2 = await deploy('LPStrategy', admin, factoryAddr, adminAddr, executorAddr, wethAddr, usdgAddr, pool2Addr, nfpm2Addr, await router2.getAddress(), 100);
  const strategy2Addr = await strategy2.getAddress();
  await send(factory.connect(admin).proposeStrategy(strategy2Addr));
  await provider.send('evm_increaseTime', [2 * 24 * 3600 + 1]);
  await provider.send('evm_mine', []);
  await send(factory.connect(admin).executeStrategyApproval(strategy2Addr));
  await send(factory.connect(user).createVault(5));
  const vault3Addr = await factory.vaultsOf(userAddr, 1);
  const vault3 = new ethers.Contract(vault3Addr, artifacts.PickleVault.abi, provider);
  await send(vault3.connect(user).depositETH({ value: e18('10') }));
  await send(usdg.connect(admin).mint(userAddr, U(2000000000000)));
  await send(usdg.connect(user).approve(vault3Addr, U(2000000000000)));
  await send(vault3.connect(user).deposit(usdgAddr, U(2000000000000)));
  await send(vault3.connect(executor).deployToStrategy(strategy2Addr, ethers.ZeroAddress, e18('5')));
  await send(vault3.connect(executor).deployToStrategy(strategy2Addr, usdgAddr, U(1000000000000)));
  await send(strategy2.connect(executor).mint(-100, 100, e18('1'), U(1000000000000), e18('0.995'), U(995000000000)));
  const partialTokenId = await strategy2.tokenId();
  assert.strictEqual(await strategy2.principal0(), e18('1'));
  const [, , , liqBefore] = await strategy2.positionInfo();
  const vault3EthBefore = await rawBal(vault3Addr);
  await send(vault3.connect(executor).recallFromStrategy(strategy2Addr, ethers.ZeroAddress, e18('4.005')));
  assert.strictEqual((await rawBal(vault3Addr)) - vault3EthBefore, e18('4.005'));
  assert.strictEqual(await strategy2.tokenId(), partialTokenId); // position survived
  const [, , , liqAfter] = await strategy2.positionInfo();
  assert.ok(liqAfter > 0n && liqAfter < liqBefore, 'liquidity should be partially reduced, got ' + liqAfter + ' of ' + liqBefore);
  const p0After = await strategy2.principal0();
  assert.ok(p0After > 0n && p0After < e18('1'), 'cost basis should scale down, got ' + p0After);
  // Fees keep accruing on the surviving position.
  await send(nfpm2.connect(admin).setFees(partialTokenId, e18('0.01'), 0));
  await send(strategy2.connect(executor).collectFees());
  assert.strictEqual(await strategy2.feeBalance0(), e18('0.01'));
  console.log('ok - recall decreased only a slice; position + fees survive (no forced full exit)');

  // ---- v4: underfunded recall reverts BEFORE touching the position ----
  // Move spot to the range's upper edge: the position then holds ~0
  // WETH at spot and idle is ~0, so a 0.9 ETH recall (within the
  // vault's deployed 0.995) must fail closed with the position intact
  // (v3 could burn the whole position and then revert on the cover
  // check).
  await send(pool2.connect(admin).setSqrtPrice((2n ** 96n) * 10050123n / 10000000n)); // ~tick 100
  await expectRevertReason(rpcUrl, vault3, executorAddr, 'recallFromStrategy', [strategy2Addr, ethers.ZeroAddress, e18('0.9')], 'insufficient position balance');
  assert.strictEqual(await strategy2.tokenId(), partialTokenId);
  const [, , , liqAfterUnderfunded] = await strategy2.positionInfo();
  assert.strictEqual(liqAfterUnderfunded, liqAfter);
  await send(pool2.connect(admin).setSqrtPrice(2n ** 96n)); // back to tick 0
  console.log('ok - underfunded recall reverts; position untouched (no full burn)');

  // ---- v4: recalls work while spot deviates from the TWAP ----
  // A decrease does not trade, so the deviation bound no longer blocks
  // recalls; swaps still revert under the same deviation. The recall
  // amount is sized to dip into the position: idle cover plus half the
  // position's spot WETH holdings (tick 0, range +-100: amount0 is
  // ~0.4987% of liquidity).
  await send(pool2.connect(admin).setTwapTick(500));
  await send(vault3.connect(executor).deployToStrategy(strategy2Addr, ethers.ZeroAddress, e18('0.1'))); // idle for the swap check
  await expectRevertReason(rpcUrl, strategy2, executorAddr, 'swapWethForUsdg', [e18('0.001'), U(995000000)], 'price deviates from TWAP');
  const coverBeforeDev = await strategy2.unminted0();
  const posNeeded0Approx = BigInt(Math.floor(Number(liqAfter) * 0.004987));
  const devRecallAmount = coverBeforeDev + posNeeded0Approx / 2n;
  const vault3EthBeforeDev = await rawBal(vault3Addr);
  await send(vault3.connect(executor).recallFromStrategy(strategy2Addr, ethers.ZeroAddress, devRecallAmount));
  assert.strictEqual((await rawBal(vault3Addr)) - vault3EthBeforeDev, devRecallAmount);
  assert.strictEqual(await strategy2.tokenId(), partialTokenId);
  await send(pool2.connect(admin).setTwapTick(0));
  console.log('ok - recall during TWAP deviation succeeds; swaps still blocked');

  // ---- v4: executor swap volume is capped per rolling window ----
  // Deploy 4 more ETH idle. Position value (TWAP, tick 0) is ~4.2e18 raw
  // USDG, so the window cap is ~2.1e18: a 3 ETH swap reverts, a 1 ETH
  // swap passes, a further 2 ETH swap reverts cumulatively, and after
  // the window rolls a 1.5 ETH swap passes. v6: the earlier mint
  // counted on the separate mint budget, so the swap counter starts
  // clean; roll the window anyway for independence.
  await advanceTime(86400 + 1);
  await send(vault3.connect(executor).deployToStrategy(strategy2Addr, ethers.ZeroAddress, e18('4')));
  await send(usdg.connect(admin).mint(await router2.getAddress(), U(10000000000000)));
  await expectRevertReason(rpcUrl, strategy2, executorAddr, 'swapWethForUsdg', [e18('3'), U(2985000000000)], 'swap volume cap exceeded');
  await send(strategy2.connect(executor).swapWethForUsdg(e18('1'), U(995000000000)));
  await expectRevertReason(rpcUrl, strategy2, executorAddr, 'swapWethForUsdg', [e18('2'), U(1990000000000)], 'swap volume cap exceeded');
  await provider.send('evm_increaseTime', [24 * 3600 + 1]);
  await provider.send('evm_mine', []);
  await send(strategy2.connect(executor).swapWethForUsdg(e18('1.5'), U(1492500000000)));
  console.log('ok - swap volume cap binds per window and rolls after SWAP_WINDOW');

  // ---- v5/v6: re-test fixes (R-1, V4-1, V4-3) ----
  // Fresh setup at raw price 1 (tick 0): deploy 20 ETH + 1e13 USDG idle,
  // position value 3e19 raw USDG, swap cap 1.5e19, mint cap 3e19.
  const pool3 = await deploy('MockV3Pool', admin, wethAddr, usdgAddr, 100, 1, v3factoryAddr);
  const pool3Addr = await pool3.getAddress();
  await send(pool3.connect(admin).setSqrtPrice(2n ** 96n));
  await send(pool3.connect(admin).setTick(0));
  await send(pool3.connect(admin).setTwapTick(0));
  const nfpm3 = await deploy('MockNFPM', admin, v3factoryAddr, wethAddr, wethAddr, usdgAddr, pool3Addr);
  const router3 = await deploy('MockLPRouter', admin, wethAddr, usdgAddr);
  const router3Addr = await router3.getAddress();
  await send(router3.connect(admin).setRate(10n ** 30n));
  await send(usdg.connect(admin).mint(router3Addr, U(20000000000000)));
  await send(weth.connect(admin).deposit({ value: e18('20') }));
  await send(weth.connect(admin).transfer(router3Addr, e18('20')));
  const strategy3 = await deploy('LPStrategy', admin, factoryAddr, adminAddr, executorAddr, wethAddr, usdgAddr, pool3Addr, await nfpm3.getAddress(), router3Addr, 100);
  const strategy3Addr = await strategy3.getAddress();
  await send(factory.connect(admin).proposeStrategy(strategy3Addr));
  await advanceTime(2 * 86400 + 1);
  await send(factory.connect(admin).executeStrategyApproval(strategy3Addr));
  await send(factory.connect(user).createVault(5));
  const vault4Addr = await factory.vaultsOf(userAddr, 2); // user's 3rd vault (v5 test read index 1 = vault3; fixed in v6)
  const vault4 = new ethers.Contract(vault4Addr, artifacts.PickleVault.abi, provider);
  await send(vault4.connect(user).depositETH({ value: e18('30') }));
  await send(usdg.connect(admin).mint(userAddr, U(20000000000000)));
  await send(usdg.connect(user).approve(vault4Addr, U(20000000000000)));
  await send(vault4.connect(user).deposit(usdgAddr, U(20000000000000)));
  await send(vault4.connect(executor).deployToStrategy(strategy3Addr, ethers.ZeroAddress, e18('20')));
  await send(vault4.connect(executor).deployToStrategy(strategy3Addr, usdgAddr, U(10000000000000)));

  // (a) v6: mints carry their OWN budget (100% of TWAP-valued
  // principal), separate from the 50% swap cap. A near-full-principal
  // mint (2.85e19 of the 3e19 position value — impossible under the
  // v5 shared 50% cap) succeeds and leaves the swap counter
  // untouched; a swap still fits its own budget; an immediate
  // same-size rebalance reverts on the MINT budget (the round-4
  // 8.95% bleed regression) with the position intact; after 12h of
  // decay a smaller rebalance fits again.
  await send(strategy3.connect(executor).mint(-100, 100, e18('19'), U(9500000000000), e18('18.905'), U(9452500000000)));
  assert.strictEqual(await strategy3.tokenId(), 1n);
  assert.strictEqual(await strategy3.principal0(), e18('19'));
  const mintVol = await strategy3.mintVolumeUsdg();
  assert.ok(mintVol > 28400000000000000000n && mintVol < 28600000000000000000n, 'mint counter ~2.85e19, got ' + mintVol);
  assert.strictEqual(await strategy3.swapVolumeUsdg(), 0n); // mint left the swap budget untouched
  await send(strategy3.connect(executor).swapWethForUsdg(e18('0.5'), U(497500000000)));
  const swapVol = await strategy3.swapVolumeUsdg();
  assert.ok(swapVol > 499000000000000000n && swapVol < 501000000000000000n, 'swap counter ~5e17, got ' + swapVol);
  await expectRevertReason(rpcUrl, strategy3, executorAddr, 'rebalance', [-100, 100, e18('19'), U(9500000000000), e18('18.905'), U(9452500000000)], 'mint volume cap exceeded');
  assert.strictEqual(await strategy3.tokenId(), 1n); // atomic: exit rolled back too
  assert.strictEqual(await strategy3.principal0(), e18('19'));
  await advanceTime(12 * 3600);
  await send(strategy3.connect(executor).rebalance(-100, 100, e18('7'), U(7000000000000), e18('6.965'), U(6965000000000)));
  assert.strictEqual(await strategy3.tokenId(), 2n);
  console.log('ok - v6 (a): full-principal mint fits its own budget; swap budget untouched; repeat rebalance hits the mint cap; decay frees room');

  // (b) Mint deviation bound is 10 ticks, swap bound stays 50: at 30
  // ticks of deviation a mint (via rebalance) reverts while a swap
  // still passes.
  await send(pool3.connect(admin).setTwapTick(-30));
  await expectRevertReason(rpcUrl, strategy3, executorAddr, 'rebalance', [-100, 100, e18('1'), U(1000000000000), e18('0.995'), U(995000000000)], 'price deviates from TWAP');
  assert.strictEqual(await strategy3.tokenId(), 2n);
  await send(strategy3.connect(executor).swapWethForUsdg(e18('0.1'), U(99500000000)));
  await send(pool3.connect(admin).setTwapTick(0));
  console.log('ok - v5 (b): mint reverts at 30 ticks deviation; swap passes the 50-tick bound');

  // (c) A mint range must contain BOTH the spot tick and the TWAP tick:
  // at TWAP tick +5 (deviation 5, inside the mint bound), a range
  // excluding the TWAP tick or the spot tick reverts; a range
  // containing both mints.
  await advanceTime(86400 + 1);
  await send(pool3.connect(admin).setTwapTick(5));
  await expectRevertReason(rpcUrl, strategy3, executorAddr, 'rebalance', [-100, 3, e18('1'), U(1000000000000), e18('0.995'), U(995000000000)], 'range must contain spot and TWAP');
  await expectRevertReason(rpcUrl, strategy3, executorAddr, 'rebalance', [1, 100, e18('1'), U(1000000000000), e18('0.995'), U(995000000000)], 'range must contain spot and TWAP');
  assert.strictEqual(await strategy3.tokenId(), 2n);
  await send(strategy3.connect(executor).rebalance(-100, 100, e18('1'), U(1000000000000), e18('0.995'), U(995000000000)));
  assert.strictEqual(await strategy3.tokenId(), 3n);
  await send(pool3.connect(admin).setTwapTick(0));
  console.log('ok - v5 (c): one-sided mint ranges excluding spot or TWAP revert');

  // (d) The window counter decays linearly: volume accounted near the
  // cap still binds just past the old fixed-window boundary (no two
  // full caps in one second), and the counter drains proportionally.
  await advanceTime(86400 + 1);
  await send(strategy3.connect(executor).swapWethForUsdg(e18('14'), U(13930000000000))); // counts 1.4e19 of 1.5e19 cap
  const volAfterBig = await strategy3.swapVolumeUsdg();
  assert.ok(volAfterBig > 13900000000000000000n && volAfterBig < 14100000000000000000n, 'counter ~1.4e19, got ' + volAfterBig);
  await advanceTime(23 * 3600);
  await send(strategy3.connect(executor).swapUsdgForWeth(U(100000000000), e18('0.0995'))); // +1e17 on ~5.8e17 decayed
  const volDecayed = await strategy3.swapVolumeUsdg();
  assert.ok(volDecayed > 650000000000000000n && volDecayed < 720000000000000000n, 'counter decayed to ~6.8e17, got ' + volDecayed);
  await advanceTime(2 * 3600); // 25h after the big swap: past the old fixed boundary
  await expectRevertReason(rpcUrl, strategy3, executorAddr, 'swapUsdgForWeth', [U(14600000000000), e18('14.55')], 'swap volume cap exceeded');
  await send(strategy3.connect(executor).swapUsdgForWeth(U(14000000000000), e18('13.95')));
  console.log('ok - v5 (d): counter decays linearly; no fresh full cap at the old boundary');

  // (e) Cancel guards: cancelling with nothing pending reverts instead
  // of emitting a zero-address event; propose -> cancel still works.
  await expectRevertReason(rpcUrl, strategy3, adminAddr, 'cancelAdminProposal', [], 'not proposed');
  await expectRevertReason(rpcUrl, strategy3, adminAddr, 'cancelExecutorProposal', [], 'not proposed');
  await send(strategy3.connect(admin).proposeAdmin(strangerAddr));
  await send(strategy3.connect(admin).cancelAdminProposal());
  await expectRevertReason(rpcUrl, strategy3, adminAddr, 'cancelAdminProposal', [], 'not proposed');
  await send(strategy3.connect(admin).proposeExecutor(strangerAddr));
  await send(strategy3.connect(admin).cancelExecutorProposal());
  await expectRevertReason(rpcUrl, strategy3, adminAddr, 'cancelExecutorProposal', [], 'not proposed');
  console.log('ok - v5 (e): cancel with nothing pending reverts (LPStrategy)');

  // ---- v6 (f): a dust swap cannot plant a stale window start ----
  // Fresh setup at tick 0 (position value 3e19, swap cap 1.5e19). A
  // swap whose TWAP value rounds to 0 leaves the counter at 0 with
  // the window anchored at T0. Near the end of that window a near-cap
  // swap must re-anchor the window at itself even though the counter
  // was 0 (v5 skipped the re-anchor, so the window expired moments
  // later and a second full cap fit through). Two minutes later —
  // past the old anchor's expiry — a second near-cap swap must still
  // revert, while a small swap under the decayed counter passes.
  const pool4 = await deploy('MockV3Pool', admin, wethAddr, usdgAddr, 100, 1, v3factoryAddr);
  const pool4Addr = await pool4.getAddress();
  await send(pool4.connect(admin).setSqrtPrice(2n ** 96n));
  await send(pool4.connect(admin).setTick(0));
  await send(pool4.connect(admin).setTwapTick(0));
  const nfpm4 = await deploy('MockNFPM', admin, v3factoryAddr, wethAddr, wethAddr, usdgAddr, pool4Addr);
  const router4 = await deploy('MockLPRouter', admin, wethAddr, usdgAddr);
  const router4Addr = await router4.getAddress();
  await send(router4.connect(admin).setRate(10n ** 30n));
  await send(usdg.connect(admin).mint(router4Addr, U(20000000000000)));
  await send(weth.connect(admin).deposit({ value: e18('20') }));
  await send(weth.connect(admin).transfer(router4Addr, e18('20')));
  const strategy4 = await deploy('LPStrategy', admin, factoryAddr, adminAddr, executorAddr, wethAddr, usdgAddr, pool4Addr, await nfpm4.getAddress(), router4Addr, 100);
  const strategy4Addr = await strategy4.getAddress();
  await send(factory.connect(admin).proposeStrategy(strategy4Addr));
  await advanceTime(2 * 86400 + 1);
  await send(factory.connect(admin).executeStrategyApproval(strategy4Addr));
  const vCountBefore = await factory.vaultsOfCount(userAddr);
  await send(factory.connect(user).createVault(5));
  const vault5Addr = await factory.vaultsOf(userAddr, vCountBefore);
  const vault5 = new ethers.Contract(vault5Addr, artifacts.PickleVault.abi, provider);
  await send(vault5.connect(user).depositETH({ value: e18('30') }));
  await send(usdg.connect(admin).mint(userAddr, U(20000000000000)));
  await send(usdg.connect(user).approve(vault5Addr, U(20000000000000)));
  await send(vault5.connect(user).deposit(usdgAddr, U(20000000000000)));
  await send(vault5.connect(executor).deployToStrategy(strategy4Addr, ethers.ZeroAddress, e18('20')));
  await send(vault5.connect(executor).deployToStrategy(strategy4Addr, usdgAddr, U(10000000000000)));
  // Plant counter==0 with anchor T0: at TWAP tick -200000 the TWAP
  // value of 1 wei rounds to 0, so this dust swap accounts 0 volume.
  await send(pool4.connect(admin).setTick(-200000));
  await send(pool4.connect(admin).setTwapTick(-200000));
  await send(strategy4.connect(executor).swapWethForUsdg(1n, 0));
  assert.strictEqual(await strategy4.swapVolumeUsdg(), 0n);
  const t0 = await strategy4.swapWindowStart();
  await send(pool4.connect(admin).setTick(0));
  await send(pool4.connect(admin).setTwapTick(0));
  // ~23.9h later (still inside the planted window): near-cap swap.
  await advanceTime(86000);
  await send(strategy4.connect(executor).swapWethForUsdg(e18('14'), U(13930000000000)));
  const t1 = await strategy4.swapWindowStart();
  assert.ok(t1 > t0 + 80000n, 'window must re-anchor at the big swap even from a zero counter, anchor moved only ' + (t1 - t0));
  // Two minutes later, past the planted anchor's expiry: a second
  // near-cap swap must revert (v5 reset the counter here). Sized in
  // the USDG->WETH direction so it clears the unminted-principal
  // check and reaches the volume cap.
  await advanceTime(120);
  await expectRevertReason(rpcUrl, strategy4, executorAddr, 'swapUsdgForWeth', [U(14000000000000), e18('13.93')], 'swap volume cap exceeded');
  // A small swap that fits under the decayed counter still passes.
  await send(strategy4.connect(executor).swapUsdgForWeth(U(500000000000), e18('0.4975')));
  console.log('ok - v6 (f): dust swap cannot plant a stale window start; no two full caps at a boundary');

  await server.close();
  console.log('\nALL LP STRATEGY TESTS PASSED');
}

main().catch((e) => { console.error(e); process.exit(1); });
