import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { Interface, id, toQuantity, ZeroHash } from 'ethers';

export const processChain = { chainId: 80002, vault: '0x1111111111111111111111111111111111111111',
  token: '0x2222222222222222222222222222222222222222', executor: '0x3333333333333333333333333333333333333333',
  beneficiary: '0x4444444444444444444444444444444444444444', governance: '0x5555555555555555555555555555555555555555' };
const abi = new Interface([
  'function disbursementExecutor() view returns (address)', 'function committeeGovernance() view returns (address)',
  'function emergencyVault() view returns (address)', 'function charityToken() view returns (address)',
  'function decimals() view returns (uint8)', 'function totalSupply() view returns (uint256)', 'function vaultBalance() view returns (uint256)',
  'function getRequest(uint256) view returns ((uint256 projectId,uint256 amount,address beneficiaryAddress,uint64 createdAt,uint64 timeoutDeadline,uint64 executedAt,uint8 status,uint8 requestMode,bool exists,bytes32 rejectReasonHash,string evidenceCid,string emergencyReason))'
]);

/** Chỉ mô phỏng transport bên ngoài; child vẫn dùng ethers ABI, PayOS parser và toàn bộ service thật. */
export async function createTreasuryProcessTransport() {
  const state = { head: 111, blockTime: Math.floor(Date.now() / 1000), gateFrom: null as number | null,
    gated: new Set<string>(), payoutReads: [] as string[], bankReads: 0, methods: [] as string[], requestBlockTags: [] as string[] };
  const held = new Set<ServerResponse>();
  function rpc(request: { id: number; method: string; params: unknown[] }) {
    state.methods.push(request.method);
    let result: unknown;
    if (request.method === 'eth_chainId') result = toQuantity(processChain.chainId);
    else if (request.method === 'eth_blockNumber') result = toQuantity(state.head);
    else if (request.method === 'eth_getBlockByNumber') {
      const number = request.params[0] === 'latest' ? state.head : Number(request.params[0]);
      result = { number: toQuantity(number), hash: id(`block${number}`), parentHash: id(`block${number - 1}`),
        timestamp: toQuantity(state.blockTime), nonce: '0x0000000000000000', difficulty: '0x0', gasLimit: '0x1c9c380', gasUsed: '0x0',
        miner: processChain.beneficiary, extraData: '0x', transactions: [], baseFeePerGas: '0x1' };
    } else if (request.method === 'eth_call') {
      const call = request.params[0] as { to: string; data: string }; const decoded = abi.parseTransaction({ data: call.data });
      if (!decoded) throw new Error('Calldata không thuộc fixture.');
      // Kiểm trực tiếp block dùng đọc hồ sơ, tách khỏi các lệnh đọc cấu hình tại latest.
      if (decoded.name === 'getRequest') state.requestBlockTags.push(String(request.params[1]));
      let value: unknown; let target: string;
      switch (decoded.name) {
        case 'disbursementExecutor': value = processChain.executor; target = processChain.vault; break;
        case 'committeeGovernance': value = processChain.governance; target = call.to.toLowerCase() === processChain.vault ? processChain.vault : processChain.executor; break;
        case 'emergencyVault': value = processChain.vault; target = processChain.executor; break;
        case 'charityToken': value = processChain.token; target = processChain.executor; break;
        case 'decimals': value = 0; target = processChain.token; break;
        case 'totalSupply': value = 100000n; target = processChain.token; break;
        case 'vaultBalance': value = 500000n; target = processChain.vault; break;
        case 'getRequest': value = [7n, 60000n, processChain.beneficiary, 1n, 9999999999n, 0n, 2n, 0n, true, ZeroHash, '', '']; target = processChain.executor; break;
        default: throw new Error('Không hỗ trợ ghi chain trong fixture.');
      }
      if (call.to.toLowerCase() !== target) throw new Error('Contract không khớp fixture.');
      result = abi.encodeFunctionResult(decoded.name, [value]);
    } else throw new Error('RPC ngoài phạm vi đọc của fixture.');
    return { jsonrpc: '2.0', id: request.id, result };
  }
  const server = createServer(async (request, response) => {
    const url = new URL(request.url || '/', 'http://127.0.0.1');
    response.setHeader('Content-Type', 'application/json');
    try {
      if (url.pathname === '/rpc' && request.method === 'POST') {
        let body = ''; for await (const chunk of request) { body += chunk.toString(); if (body.length > 65536) throw new Error('RPC quá lớn.'); }
        const message = JSON.parse(body);
        response.end(JSON.stringify(Array.isArray(message) ? message.map(rpc) : rpc(message))); return;
      }
      if (request.method !== 'GET') throw new Error('Không cho tạo giao dịch trong fixture.');
      if (url.pathname === '/v1/payouts-account/balance') {
        state.bankReads += 1;
        response.end(JSON.stringify({ code: '00', data: { currency: 'VND', balance: '20000000', accountNumber: 'process-test-account' } })); return;
      }
      if (url.pathname !== '/v1/payouts') throw new Error('Đường dẫn ngoài fixture.');
      const referenceId = url.searchParams.get('referenceId') || '';
      if (!/^normal-[1-9][0-9]*$/.test(referenceId)) throw new Error('Reference ngoài fixture.');
      state.payoutReads.push(referenceId);
      if (state.gateFrom !== null && Number(referenceId.slice(7)) >= state.gateFrom) {
        state.gated.add(referenceId); held.add(response); response.on('close', () => held.delete(response)); return;
      }
      response.end(JSON.stringify({ code: '00', data: { payouts: [{ referenceId, transactions: [{ referenceId,
        transactionId: `provider-${referenceId}`, amount: 60000, toBin: '970436', toAccountNumber: 'process-test-recipient', state: 'SUCCEEDED' }]
      }], pagination: { total: 1, hasMore: false } } }));
    } catch {
      response.statusCode = 400; response.end(JSON.stringify({ error: 'Fixture chỉ hỗ trợ các thao tác đọc đã khai báo.' }));
    }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Không mở được transport loopback.');
  return { state, url: `http://127.0.0.1:${address.port}`, async close() {
    for (const response of held) response.destroy(); server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  } };
}
