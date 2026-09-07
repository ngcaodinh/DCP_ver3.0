import { BrowserProvider, type Eip1193Provider, getAddress } from 'ethers';

export type FeedbackModerationVoteSignaturePayload = {
  signingRequestId: string;
  domain: { name: 'DCPFeedbackModeration'; version: '1'; chainId: number };
  types: { FeedbackModerationVote: Array<{ name: string; type: string }> };
  value: {
    decisionId: string;
    feedbackIdHash: string;
    action: number;
    approved: boolean;
    reasonHash: string;
    nonce: string;
    deadline: string;
  };
};

type EthereumBrowserWindow = Window & { ethereum?: Eip1193Provider };

/** Ký typed data moderation do backend phát hành, giữ domain off-chain tách biệt với EIP-712 của contract governance. */
export async function signFeedbackModerationVote(payload: FeedbackModerationVoteSignaturePayload): Promise<{
  signature: string;
  signingRequestId: string;
}> {
  const ethereum = (window as EthereumBrowserWindow).ethereum;
  if (!ethereum) throw new Error('Không tìm thấy MetaMask hoặc ví EVM tương thích.');
  const provider = new BrowserProvider(ethereum);
  await provider.send('eth_requestAccounts', []);
  const network = await provider.getNetwork();
  if (Number(network.chainId) !== payload.domain.chainId) {
    throw new Error(`Ví đang ở sai mạng. Vui lòng chuyển sang chain ID ${payload.domain.chainId} rồi thử lại.`);
  }
  const signer = await provider.getSigner();
  getAddress(await signer.getAddress());
  const signature = await signer.signTypedData(payload.domain, payload.types, {
    ...payload.value,
    nonce: BigInt(payload.value.nonce),
    deadline: BigInt(payload.value.deadline)
  });
  return { signature, signingRequestId: payload.signingRequestId };
}
