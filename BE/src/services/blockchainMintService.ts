import { ethers } from 'ethers';
import { recordBlockchainTransaction } from '../utils/blockchainMetrics';
import { getDepositMintScope, type DepositMintScope } from './depositMintReceipt.service';

const mintAbi = [
  'function mintFromBackend(address receiver, uint256 amount, string orderCode) external returns (bool)'
];

type MintResult = {
  transactionHash: string;
};

/**
 * Hàm mint token on-chain cho giao dịch nạp tiền.
 * Kiểm mạng và deployment đã lưu trước khi ký; chỉ mint sau khi thanh toán đã được xác thực.
 */
export async function mintTokenForDeposit(walletAddress: string, amountToken: number, orderCode: string, expectedScope = getDepositMintScope()): Promise<MintResult> {
  const rpcUrl = process.env.BLOCKCHAIN_RPC_URL;
  const privateKey = process.env.BACKEND_MINTER_PRIVATE_KEY;
  const tokenContractAddress = process.env.CHARITY_TOKEN_CONTRACT_ADDRESS;

  if (!rpcUrl || !privateKey || !tokenContractAddress) {
    throw new Error('Thiếu cấu hình mint on-chain. Kiểm tra BLOCKCHAIN_RPC_URL, BACKEND_MINTER_PRIVATE_KEY, CHARITY_TOKEN_CONTRACT_ADDRESS.');
  }

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  try {
    const scope: DepositMintScope = getDepositMintScope();
    if (scope.chainId !== expectedScope.chainId || scope.tokenAddress !== expectedScope.tokenAddress
      || (await provider.getNetwork()).chainId !== BigInt(expectedScope.chainId)) throw new Error('Deployment mint không khớp nguồn nạp.');
    const latestScope = getDepositMintScope();
    if (process.env.BLOCKCHAIN_RPC_URL !== rpcUrl || latestScope.chainId !== scope.chainId || latestScope.tokenAddress !== scope.tokenAddress) {
      throw new Error('Cấu hình mint đổi trước khi ký.');
    }
    const signer = new ethers.Wallet(privateKey, provider);
    const tokenContract = new ethers.Contract(scope.tokenAddress, mintAbi, signer);

    const submittedAtMs = Date.now();
    const mintTransaction = await tokenContract.mintFromBackend(walletAddress, amountToken, orderCode);
    const transactionReceipt = await mintTransaction.wait(2);

    if (!transactionReceipt?.hash) {
      throw new Error('Không lấy được transaction hash sau khi mint token.');
    }

    recordBlockchainTransaction({
      operation: 'mint_deposit',
      receipt: transactionReceipt,
      startedAtMs: submittedAtMs
    });

    if (transactionReceipt.status !== 1) {
      throw new Error(`Mint token nạp tiền bị revert on-chain (hash=${transactionReceipt.hash}, status=${transactionReceipt.status}).`);
    }

    return { transactionHash: transactionReceipt.hash };
  } finally { provider.destroy(); }
}
