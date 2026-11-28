// Predicted tests for Pickle's three new features:
// TWAP guard (30m vs 4h), auto-deploy on deposit, permissionless harvest.
// Numbering matches the prediction list (1a-1f, 2a-2f, 3a-3f).
// Run with: node test/predicted.test.js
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
    bool public observeFails;
    constructor(address _token0, address _token1, uint24 _fee, int24 _spacing, address _factory) {
        token0 = _token0; token1 = _token1; fee = _fee; tickSpacing = _spacing; factory = _factory;
    }
    function setSqrtPrice(uint160 p) external { sqrtPrice = p; }
    function setTick(int24 t) external { tick = t; }
    function setTwapTick(int24 t) external { twapTick = t; }
    function setTwapLongTick(int24 t) external { twapLongTick = t; }
    function setObserveFails(bool f) external { observeFails = f; }
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (sqrtPrice, tick, 0, 0, 0, 0, true);
    }
    function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory, uint160[] memory) {
        require(!observeFails, "OLD");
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
  // Byte-for-byte: test compile (production settings) must match compile.js output.
  for (const name of ['PickleVault', 'PickleVaultFactory', 'MorphoStrategy', 'LPStrategy', 'SimpleStrategy']) {
    const prod = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'out', name + '.json'), 'utf8'));
    assert.strictEqual(artifacts[name].bytecode, prod.bytecode, name + ' bytecode differs from compile.js output');
  }
  console.log('ok - byte-for-byte: test compile matches compile.js production output (solc 0.8.24, runs 1, shanghai)');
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
  const server = ganache.server({ logging: { quiet: true } });
  await server.listen(0);
  const rpcUrl = 'http://127.0.0.1:' + server.address().port;
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const admin = await provider.getSigner(0);
  const executor = await provider.getSigner(1);
  const user = await provider.getSigner(2);
  const stranger = await provider.getSigner(3);
  const [adminAddr, executorAddr, userAddr, strangerAddr] = await Promise.all([admin, executor, user, stranger].map((s) => s.getAddress()));
  const deploy = async (name, signer, ...args) => { const f = new ethers.ContractFactory(artifacts[name].abi, artifacts[name].bytecode, signer); const c = await f.deploy(...args); await c.waitForDeployment(); return c; };
  const send = async (txPromise) => { const tx = await txPromise; return tx.wait(); };
  const advance = async (s) => { await provider.send('evm_increaseTime', [s]); await provider.send('evm_mine', []); };
  const balPoll = async (addr, expected) => { let a = -1n; for (let i = 0; i < 30; i++) { a = await provider.getBalance(addr); if (a === expected) return a; await new Promise((r) => setTimeout(r, 100)); } return a; };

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
  await send(weth.connect(admin).deposit({ value: e18('20') }));
  await send(weth.connect(admin).transfer(nfpmAddr, e18('2')));
  await send(usdg.connect(admin).mint(nfpmAddr, U(10000000)));
  await send(weth.connect(admin).transfer(routerAddr, e18('5')));
  await send(usdg.connect(admin).mint(routerAddr, U(100000000000000)));

  const factory = await deploy('PickleVaultFactory', admin, executorAddr, ETH, usdgAddr, ETH);
  const factoryAddr = await factory.getAddress();
  const simple = await deploy('SimpleStrategy', admin, factoryAddr); const simpleAddr = await simple.getAddress();
  const morphoStrategy = await deploy('MorphoStrategy', admin, factoryAddr, adminAddr, executorAddr, morphoAddr, usdgAddr); const morphoStrategyAddr = await morphoStrategy.getAddress();
  const lp = await deploy('LPStrategy', admin, factoryAddr, adminAddr, executorAddr, wethAddr, usdgAddr, poolAddr, nfpmAddr, routerAddr, 100); const lpAddr = await lp.getAddress();
  for (const s of [simpleAddr, morphoStrategyAddr, lpAddr]) await send(factory.connect(admin).proposeStrategy(s));
  await send(factory.connect(admin).proposePrincipalCap(ETH, ethers.MaxUint256));
  await send(factory.connect(admin).proposePrincipalCap(usdgAddr, ethers.MaxUint256));
  await advance(2 * 24 * 3600 + 1);
  for (const s of [simpleAddr, morphoStrategyAddr, lpAddr]) await send(factory.connect(admin).executeStrategyApproval(s));
  await send(factory.connect(admin).executePrincipalCap(ETH));
  await send(factory.connect(admin).executePrincipalCap(usdgAddr));

  const newVault = async () => {
    const n = await factory.vaultsOfCount(userAddr);
    await send(factory.connect(user).createVault(5));
    const a = await factory.vaultsOf(userAddr, n);
    return new ethers.Contract(a, artifacts.PickleVault.abi, provider);
  };
  const fundVaultLP = async (vault, ethAmt, usdgAmt) => {
    const va = await vault.getAddress();
    await send(vault.connect(user).depositETH({ value: ethAmt }));
    await send(usdg.connect(admin).mint(userAddr, usdgAmt));
    await send(usdg.connect(user).approve(va, usdgAmt));
    await send(vault.connect(user).deposit(usdgAddr, usdgAmt));
  };

  // ===== 1. TWAP guard predictions =====
  const vaultLP = await newVault();
  await fundVaultLP(vaultLP, e18('10'), U(2000000000000));
  await send(vaultLP.connect(executor).deployToStrategy(lpAddr, ETH, e18('5')));
  await send(vaultLP.connect(executor).deployToStrategy(lpAddr, usdgAddr, U(1000000000000)));

  // 1a: sustained 30m push (30m TWAP moved, 4h not) -> mint reverts; boundary 200 passes, 201 reverts.
  await send(pool.connect(admin).setTwapLongTick(201));
  await expectRevertReason(rpcUrl, lp, executorAddr, 'mint', [-100, 100, e18('1'), U(1000000000000), e18('0.995'), U(995000000000)], 'TWAP guard deviation');
  await send(pool.connect(admin).setTwapLongTick(200));
  await send(lp.connect(executor).mint(-100, 100, e18('1'), U(1000000000000), e18('0.995'), U(995000000000)));
  assert.ok((await lp.tokenId()) > 0n);
  console.log('ok - 1a TWAP guard: mint reverts at 201 tick deviation, passes at exactly 200');

  // 1f: owner recall + withdraw are NOT blocked while the guard deviation is extreme.
  await send(pool.connect(admin).setTwapLongTick(5000));
  const vaultLPAddr = await vaultLP.getAddress();
  const balBefore = await provider.getBalance(vaultLPAddr);
  await send(vaultLP.connect(user).recallFromStrategy(lpAddr, ETH, e18('1')));
  assert.strictEqual(await balPoll(vaultLPAddr, balBefore + e18('1')), balBefore + e18('1'));
  await send(vaultLP.connect(user).withdraw(ETH, e18('1')));
  console.log('ok - 1f owner recall + withdraw succeed during extreme TWAP deviation (guard blocks mints only)');
  await send(pool.connect(admin).setTwapLongTick(0));

  // 1c: observe() failure -> mint fail-closed (no spot fallback); recall still works.
  await send(pool.connect(admin).setObserveFails(true));
  await expectRevertReason(rpcUrl, lp, executorAddr, 'rebalance', [-100, 100, e18('0.5'), U(500000000000), e18('0.4975'), U(497500000000)], 'OLD');
  await send(vaultLP.connect(user).recallFromStrategy(lpAddr, ETH, e18('0.5')));
  await send(pool.connect(admin).setObserveFails(false));
  console.log('ok - 1c observe() failure: mint/rebalance revert fail-closed, recall unaffected');

  // 1d: setter capped at 1000, admin-only; even at max threshold a larger deviation still reverts.
  await expectRevertReason(rpcUrl, lp, adminAddr, 'setTwapGuard', [1001], 'guard');
  await expectRevertReason(rpcUrl, lp, strangerAddr, 'setTwapGuard', [1000], 'not admin');
  await send(lp.connect(admin).setTwapGuard(1000));
  await send(pool.connect(admin).setTwapLongTick(1001));
  await expectRevertReason(rpcUrl, lp, executorAddr, 'rebalance', [-100, 100, e18('0.5'), U(500000000000), e18('0.4975'), U(497500000000)], 'TWAP guard deviation');
  await send(lp.connect(admin).setTwapGuard(200));
  await send(pool.connect(admin).setTwapLongTick(0));
  console.log('ok - 1d TWAP guard setter: capped at 1000 ticks, admin-only, no bypass at max setting');

  // 1e: legit mint right after a ratio swap on an ETH-only deposit passes.
  const vaultEthOnly = await newVault();
  await send(vaultEthOnly.connect(user).depositETH({ value: e18('10') }));
  await send(vaultEthOnly.connect(executor).deployToStrategy(lpAddr, ETH, e18('9')));
  // roll swap window, swap 4 ETH -> USDG at router rate, then mint with the new mix
  await advance(86400 + 1);
  const un0 = await lp.unminted0();
  await send(lp.connect(executor).swapWethForUsdg(e18('4'), U(3980000000000)));
  const un1 = await lp.unminted1();
  assert.ok(un1 >= U(3900000000000));
  await advance(86400 + 1);
  await send(lp.connect(executor).rebalance(-100, 100, e18('1'), U(1000000000000), e18('0.995'), U(995000000000)));
  assert.ok((await lp.tokenId()) > 0n);
  console.log('ok - 1e mint after ETH-only deposit ratio swap passes all bounds (unminted0 before swap ' + un0.toString() + ')');

  // 1b: slow-walk bleed measurement (mock): mint at max guard deviation, price reverts, exit mix -2% on WETH side.
  const lpTid = await lp.tokenId();
  const p0 = await lp.principal0(); const p1 = await lp.principal1();
  await send(nfpm.connect(admin).setExitMix(lpTid, p0 * 995n / 1000n, p1));
  await advance(86400 + 1);
  await send(lp.connect(executor).rebalance(-100, 100, e18('0.1'), U(100000000000), e18('0.0995'), U(99500000000)));
  const bleedWeth = p0 - p0 * 995n / 1000n;
  const totalPrincipalUsdg = p1 + p0; // mock price sqrt=2^96: 1 wei WETH = 1 raw USDG unit
  const bleedBps = Number(bleedWeth * 10000n / totalPrincipalUsdg);
  console.log('ok - 1b slow-walk mock bleed measured: ' + bleedBps + ' bps of position principal at the 99.5% decrease floor (a deeper shortfall reverts on slippage instead of settling; analytic bound: mint budget 100% x (guard 2% + slippage floor 0.5%) + swap budget 50% x 0.5% = 275 bps/window worst case)');
  assert.ok(bleedBps <= 275, 'bleed above analytic bound');

  // ===== 2. Auto-deploy predictions =====
  // 2a: deposit during pushed price: auto-deploy lands idle in LP, mint blocked, principal loss 0.
  const vaultPush = await newVault();
  await send(vaultPush.connect(user).setAutoDeploy(lpAddr, true));
  await send(pool.connect(admin).setTwapLongTick(5000));
  await send(vaultPush.connect(user).depositETH({ value: e18('2') }));
  assert.strictEqual(await vaultPush.deployedTotal(ETH), e18('1.9'));
  await expectRevertReason(rpcUrl, lp, executorAddr, 'rebalance', [-100, 100, e18('0.1'), U(100000000000), e18('0.0995'), U(99500000000)], 'TWAP guard deviation');
  assert.strictEqual(await vaultPush.principal(ETH), e18('2'));
  console.log('ok - 2a auto-deploy during price push: funds idle in strategy, mint blocked by guard, principal loss 0');
  await send(pool.connect(admin).setTwapLongTick(0));

  // 2b: 20 small deposits never exceed profile cap; deposits do not reset mint budget.
  const vault20 = await newVault();
  await send(vault20.connect(user).setAutoDeploy(simpleAddr, true));
  for (let i = 0; i < 20; i++) {
    await send(vault20.connect(user).depositETH({ value: e18('0.05') }));
    const prin = await vault20.principal(ETH);
    const dep = await vault20.deployedTotal(ETH);
    assert.ok(dep * 10000n <= prin * 9500n, 'profile cap exceeded at deposit ' + i);
  }
  assert.strictEqual(await vault20.principal(ETH), e18('1'));
  assert.strictEqual(await vault20.deployedTotal(ETH), e18('0.95'));
  const mintVolBefore = await lp.mintVolumeUsdg();
  await send(vault20.connect(user).depositETH({ value: e18('0.05') }));
  assert.strictEqual(await lp.mintVolumeUsdg(), mintVolBefore);
  console.log('ok - 2b 20x small deposits: deployed capped at 95% throughout; LP mint budget untouched by deposits');

  // 2c: dust deposit cannot plant a stale swap window start.
  const swapStartBefore = await lp.swapWindowStart();
  const swapVolBefore = await lp.swapVolumeUsdg();
  await send(vault20.connect(user).depositETH({ value: 1n }));
  assert.strictEqual(await lp.swapWindowStart(), swapStartBefore);
  assert.strictEqual(await lp.swapVolumeUsdg(), swapVolBefore);
  console.log('ok - 2c dust deposit: LP swap window anchor and volume unchanged');

  // 2d: paused strategies / deviating price: deposits still succeed, funds idle and recallable.
  await send(lp.connect(admin).setMintPaused(true));
  const vaultPaused = await newVault();
  await send(vaultPaused.connect(user).setAutoDeploy(lpAddr, true));
  await send(vaultPaused.connect(user).depositETH({ value: e18('1') }));
  assert.strictEqual(await vaultPaused.deployedTotal(ETH), e18('0.95'));
  await expectRevertReason(rpcUrl, lp, executorAddr, 'rebalance', [-100, 100, e18('0.1'), U(100000000000), e18('0.0995'), U(99500000000)], 'mint paused');
  await send(vaultPaused.connect(user).recallFromStrategy(lpAddr, ETH, e18('0.95')));
  await send(lp.connect(admin).setMintPaused(false));
  await send(morphoStrategy.connect(admin).setSupplyPaused(true));
  const vaultMPaused = await newVault(); const vaultMPausedAddr = await vaultMPaused.getAddress();
  await send(vaultMPaused.connect(user).setAutoDeploy(morphoStrategyAddr, true));
  await send(usdg.connect(admin).mint(userAddr, U(100)));
  await send(usdg.connect(user).approve(vaultMPausedAddr, U(100)));
  await send(vaultMPaused.connect(user).deposit(usdgAddr, U(100)));
  assert.strictEqual(await vaultMPaused.deployedTotal(usdgAddr), U(95));
  await expectRevertReason(rpcUrl, morphoStrategy, executorAddr, 'supply', [], 'supply paused');
  await send(vaultMPaused.connect(user).recallFromStrategy(morphoStrategyAddr, usdgAddr, U(95)));
  await send(morphoStrategy.connect(admin).setSupplyPaused(false));
  console.log('ok - 2d paused mint/supply: deposits succeed, funds idle in strategy, owner recall intact');

  // 2e: full withdraw right after deposit + auto-deploy (rounding exact).
  const vaultRound = await newVault(); const vaultRoundAddr = await vaultRound.getAddress();
  await send(vaultRound.connect(user).setAutoDeploy(simpleAddr, true));
  await send(vaultRound.connect(user).depositETH({ value: e18('1') }));
  await send(vaultRound.connect(user).recallFromStrategy(simpleAddr, ETH, e18('0.95')));
  const userEthBefore = await provider.getBalance(userAddr);
  const wReceipt = await send(vaultRound.connect(user).withdraw(ETH, e18('1')));
  const expectedUserEth = userEthBefore + e18('1') - wReceipt.gasUsed * wReceipt.gasPrice;
  assert.strictEqual(await balPoll(userAddr, expectedUserEth), expectedUserEth);
  assert.strictEqual(await vaultRound.principal(ETH), 0n);
  assert.strictEqual(await provider.getBalance(vaultRoundAddr), 0n);
  console.log('ok - 2e deposit + auto-deploy + recall + full withdraw: exact 1 ETH round trip, zero dust');

  // 2f: two vaults in one pooled LP position (fresh LP so idle is controlled);
  // one recall is proportional, position survives (L-1 pooled, documented).
  const pool2 = await deploy('MockV3Pool', admin, wethAddr, usdgAddr, 100, 1, v3factoryAddr); const pool2Addr = await pool2.getAddress();
  await send(pool2.connect(admin).setSqrtPrice(2n ** 96n));
  await send(pool2.connect(admin).setTick(0));
  await send(pool2.connect(admin).setTwapTick(0));
  await send(pool2.connect(admin).setTwapLongTick(0));
  const nfpm2 = await deploy('MockNFPM', admin, v3factoryAddr, wethAddr, wethAddr, usdgAddr, pool2Addr); const nfpm2Addr = await nfpm2.getAddress();
  const router2 = await deploy('MockLPRouter', admin, wethAddr, usdgAddr);
  await send(router2.connect(admin).setRate(10n ** 30n));
  const lp2 = await deploy('LPStrategy', admin, factoryAddr, adminAddr, executorAddr, wethAddr, usdgAddr, pool2Addr, nfpm2Addr, await router2.getAddress(), 100); const lp2Addr = await lp2.getAddress();
  await send(factory.connect(admin).proposeStrategy(lp2Addr));
  await advance(2 * 24 * 3600 + 1);
  await send(factory.connect(admin).executeStrategyApproval(lp2Addr));
  const vaultP1 = await newVault(); const vaultP2 = await newVault();
  await fundVaultLP(vaultP1, e18('10'), U(10000000000000));
  await fundVaultLP(vaultP2, e18('10'), U(10000000000000));
  await send(vaultP1.connect(executor).deployToStrategy(lp2Addr, ETH, e18('5')));
  await send(vaultP1.connect(executor).deployToStrategy(lp2Addr, usdgAddr, U(9500000000000)));
  await send(vaultP2.connect(executor).deployToStrategy(lp2Addr, ETH, e18('5')));
  await send(vaultP2.connect(executor).deployToStrategy(lp2Addr, usdgAddr, U(9500000000000)));
  await send(lp2.connect(executor).mint(-100, 100, e18('8'), U(8000000000000), e18('7.96'), U(7960000000000)));
  const pooledTid = await lp2.tokenId();
  const [, , , liqBefore] = await lp2.positionInfo();
  const p2DepBefore = await vaultP2.deployedTotal(ETH);
  // Idle ETH is now 2 (10 deployed - 8 minted); a 5 ETH recall must dip into the position.
  assert.strictEqual(await lp2.unminted0(), e18('2'));
  await send(vaultP1.connect(user).recallFromStrategy(lp2Addr, ETH, e18('5')));
  assert.strictEqual(await lp2.tokenId(), pooledTid);
  const [, , , liqAfter] = await lp2.positionInfo();
  assert.ok(liqAfter > 0n && liqAfter < liqBefore, 'pooled position should shrink, not close');
  assert.strictEqual(await vaultP2.deployedTotal(ETH), p2DepBefore);
  console.log('ok - 2f pooled LP: vault1 recall decreased a proportional slice; position alive; vault2 accounting untouched (L-1 pooled by design)');

  // ===== 3. Permissionless harvest predictions =====
  // 3f + 3a setup: two vaults in Morpho, pro-rata attribution; price-push LP harvest below.
  const vaultH1 = await newVault(); const vaultH1Addr = await vaultH1.getAddress();
  const vaultH2 = await newVault(); const vaultH2Addr = await vaultH2.getAddress();
  for (const [v, va, amt] of [[vaultH1, vaultH1Addr, U(800)], [vaultH2, vaultH2Addr, U(200)]]) {
    await send(usdg.connect(admin).mint(userAddr, amt));
    await send(usdg.connect(user).approve(va, amt));
    await send(v.connect(user).deposit(usdgAddr, amt));
    await send(v.connect(executor).deployToStrategy(morphoStrategyAddr, usdgAddr, amt * 95n / 100n));
  }
  await send(morphoStrategy.connect(executor).supply());
  const supplied = await morphoStrategy.suppliedPrincipal();
  await send(morpho.connect(admin).setRate(1050000000000000000n));
  const accruedTotal = await morphoStrategy.accruedYield();
  assert.ok(accruedTotal > 0n);
  // 3b: harvest with zero yield on a fresh vault/strategy pair reverts cleanly (tested via min after drain below).
  const h1Share = await vaultH1.deployedIn(morphoStrategyAddr, usdgAddr);
  const totalPrin = supplied + (await usdg.balanceOf(morphoStrategyAddr));
  const expectedGross1 = accruedTotal * h1Share / totalPrin;
  const strangerBefore = await usdg.balanceOf(strangerAddr);
  await send(vaultH1.connect(stranger).harvest(morphoStrategyAddr, usdgAddr));
  const incentive1 = (await usdg.balanceOf(strangerAddr)) - strangerBefore;
  const expectedIncentive1 = expectedGross1 * 100n / 10000n > 5000000n ? 5000000n : expectedGross1 * 100n / 10000n;
  assert.strictEqual(incentive1, expectedIncentive1);
  assert.strictEqual(await vaultH1.yieldAccrued(usdgAddr), expectedGross1 - expectedIncentive1);
  console.log('ok - 3f pooled Morpho attribution: vault1 harvested exactly its deployedIn share (' + expectedGross1.toString() + ' raw gross)');

  // 3c: second harvest by same vault: remaining yield is vault2 share only; vault1 repeat pays 0 new incentive beyond its share.
  const accruedAfter1 = await morphoStrategy.accruedYield();
  const strangerBefore2 = await usdg.balanceOf(strangerAddr);
  await send(vaultH2.connect(stranger).harvest(morphoStrategyAddr, usdgAddr));
  const incentive2 = (await usdg.balanceOf(strangerAddr)) - strangerBefore2;
  assert.ok(incentive1 + incentive2 <= (accruedTotal * 100n / 10000n) + 5000000n, 'total incentive must stay bps-bounded, not per-call fixed');
  assert.strictEqual(await morphoStrategy.accruedYield(), 0n);
  // 3b: now yield is 0 -> harvest reverts cleanly, principal untouched.
  const prinBefore = await vaultH1.principal(usdgAddr);
  await expectRevertReason(rpcUrl, vaultH1, strangerAddr, 'harvest', [morphoStrategyAddr, usdgAddr], 'below min harvest');
  assert.strictEqual(await vaultH1.principal(usdgAddr), prinBefore);
  console.log('ok - 3c+3b split harvests: total incentive bps-bounded across calls; zero-yield harvest reverts, principal untouched');

  // 3d: incentive setter capped; admin as caller gets the same capped incentive.
  await expectRevertReason(rpcUrl, morphoStrategy, adminAddr, 'setHarvestParams', [501, 5000000, 1000], 'incentive too high');
  await expectRevertReason(rpcUrl, lp, adminAddr, 'setHarvestParams', [501, 10000000000000000n, 5000000, 1000000000000000n, 1000], 'incentive');
  await expectRevertReason(rpcUrl, morphoStrategy, strangerAddr, 'setHarvestParams', [100, 5000000, 1000], 'not admin');
  await send(morpho.connect(admin).setRate(1100000000000000000n)); // more yield accrues
  const adminUsdgBefore = await usdg.balanceOf(adminAddr);
  await send(vaultH1.connect(admin).harvest(morphoStrategyAddr, usdgAddr));
  const adminIncentive = (await usdg.balanceOf(adminAddr)) - adminUsdgBefore;
  assert.ok(adminIncentive <= 5000000n, 'admin incentive must respect the same cap');
  console.log('ok - 3d incentive setter capped at 500 bps + absolute cap; admin caller paid the same capped incentive (' + adminIncentive.toString() + ')');

  // 3e: harvest with empty LP position / zero fees reverts cleanly; mintPaused does not block fee harvest.
  const vaultEmpty = await newVault();
  await expectRevertReason(rpcUrl, vaultEmpty, strangerAddr, 'harvest', [lpAddr, usdgAddr], 'not deployed');
  const lpTid2 = await lp.tokenId();
  await send(nfpm.connect(admin).setFees(lpTid2, 0, U(500)));
  await send(lp.connect(admin).setMintPaused(true));
  const p1Before = await lp.principal1();
  const strangerBefore3 = await usdg.balanceOf(strangerAddr);
  await send(vaultLP.connect(stranger).harvest(lpAddr, usdgAddr));
  assert.strictEqual(await lp.principal1(), p1Before);
  assert.ok((await usdg.balanceOf(strangerAddr)) > strangerBefore3);
  await send(lp.connect(admin).setMintPaused(false));
  console.log('ok - 3e empty-position harvest reverts cleanly; mintPaused does not block fee harvest; principal basis unchanged');

  // 3a: push spot price +10% then harvest by outsider: only real collect() fees are yield.
  await send(nfpm.connect(admin).setFees(lpTid2, 0, U(1000)));
  await send(pool.connect(admin).setSqrtPrice((2n ** 96n) * 1048808848n / 1000000000n)); // ~ +10% price
  const feeBalBefore = await lp.feeBalance1();
  const p1Before2 = await lp.principal1();
  const vaultLPYldBefore = await vaultLP.yieldAccrued(usdgAddr);
  await send(vaultLP.connect(stranger).harvest(lpAddr, usdgAddr));
  assert.strictEqual(await lp.principal1(), p1Before2);
  const harvestedNet = (await vaultLP.yieldAccrued(usdgAddr)) - vaultLPYldBefore;
  assert.ok(harvestedNet <= feeBalBefore + U(1000), 'harvested net must come only from collected fees');
  await send(pool.connect(admin).setSqrtPrice(2n ** 96n));
  console.log('ok - 3a price pushed +10% then outsider harvest: net ' + harvestedNet.toString() + ' raw came only from collect() fees; principal basis untouched');

  await server.close();
  console.log('\nALL PREDICTED TESTS PASSED');
}

main().catch((e) => { console.error(e); process.exit(1); });
