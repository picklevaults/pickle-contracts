const fs = require('fs');
const path = require('path');
const solc = require('solc');

const FILES = ['PickleVault.sol', 'PickleVaultFactory.sol', 'SimpleStrategy.sol', 'MorphoStrategy.sol', 'LPStrategy.sol'];
const sources = {};
for (const f of FILES) {
  sources[f] = { content: fs.readFileSync(path.join(__dirname, 'contracts', f), 'utf8') };
}
const input = {
  language: 'Solidity',
  sources,
  settings: {
    optimizer: { enabled: true, runs: 1 },
    viaIR: true,
    evmVersion: 'shanghai',
    outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } },
  },
};
const out = JSON.parse(solc.compile(JSON.stringify(input)));
let failed = false;
for (const e of out.errors || []) {
  console.log(e.severity.toUpperCase() + ': ' + e.formattedMessage);
  if (e.severity === 'error') failed = true;
}
if (failed) process.exit(1);
fs.mkdirSync(path.join(__dirname, 'out'), { recursive: true });
for (const [file, contracts] of Object.entries(out.contracts)) {
  for (const [name, c] of Object.entries(contracts)) {
    if (!c.evm.bytecode.object) continue;
    fs.writeFileSync(path.join(__dirname, 'out', name + '.json'),
      JSON.stringify({ contractName: name, source: file, abi: c.abi, bytecode: c.evm.bytecode.object }, null, 2));
    const runtime = c.evm.deployedBytecode.object.length / 2;
    console.log(`OK ${name}: creation ${c.evm.bytecode.object.length / 2} bytes, runtime ${runtime} bytes (EIP-170 limit 24576), ${c.abi.length} ABI entries`);
    if (runtime > 24576) { console.log('OVER EIP-170: ' + name); failed = true; }
  }
}
if (failed) process.exit(1);
