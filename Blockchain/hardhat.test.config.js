import hardhatToolboxMochaEthers from '@nomicfoundation/hardhat-toolbox-mocha-ethers';
import { fileURLToPath } from 'node:url';

// Kiểm thử local độc lập, không nạp .env hoặc cấu hình ví/RPC triển khai.
export default {
  plugins: [hardhatToolboxMochaEthers],
  // Dùng solc đã khóa phiên bản trong package để kiểm thử không cần tải compiler từ mạng.
  solidity: { compilers: [{ version: '0.8.28', path: fileURLToPath(import.meta.resolve('solc/soljson.js')), settings: { evmVersion: 'cancun', optimizer: { enabled: true, runs: 200 }, viaIR: true } }] },
  paths: { tests: './test' },
  test: { mocha: { timeout: 30000 } }
};
