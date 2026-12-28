/* eslint-disable @typescript-eslint/no-require-imports */
const { config } = require('dotenv');
const mongoose = require('mongoose');
const { Contract, JsonRpcProvider, getAddress, id } = require('ethers');
config();

/** Đọc tham số tường minh của thao tác vận hành liên kết ví Regulatory hiện hữu. */
function argument(name) {
  return process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3).trim() || '';
}

/** Liên kết ví đã được cấp role trên Vault; không cấp ghế thứ sáu và không tự tạo khóa bí mật. */
async function linkRegulatoryWallet() {
  const email = argument('email').toLowerCase();
  const wallet = getAddress(argument('wallet')).toLowerCase();
  if (!email || !process.env.MONGODB_URI || !process.env.BLOCKCHAIN_RPC_URL || !process.env.EMERGENCY_RESERVE_VAULT_ADDRESS) throw new Error('Cần --email, --wallet và cấu hình MongoDB/RPC/Vault.');
  const provider = new JsonRpcProvider(process.env.BLOCKCHAIN_RPC_URL);
  try {
    if ((await provider.getNetwork()).chainId !== BigInt(process.env.BLOCKCHAIN_CHAIN_ID || '0')) throw new Error('Sai chain ID.');
    const vault = new Contract(process.env.EMERGENCY_RESERVE_VAULT_ADDRESS, ['function hasRole(bytes32,address) view returns (bool)'], provider);
    if (!await vault.hasRole(id('REGULATORY_APPROVER_ROLE'), wallet)) throw new Error('Ví chưa có REGULATORY_APPROVER_ROLE trên Vault.');
    await mongoose.connect(process.env.MONGODB_URI, { dbName: process.env.MONGODB_DB_NAME || undefined });
    const users = mongoose.connection.collection('authusers');
    const user = await users.findOne({ email, role: 'regulatory', accountStatus: 'ACTIVE', isSybil: false });
    if (!user) throw new Error('Không tìm thấy Regulatory đang hoạt động.');
    if (await users.findOne({ governanceWalletAddress: wallet, id: { $ne: user.id } })) throw new Error('Ví đã thuộc tài khoản khác.');
    if (user.governanceWalletAddress && user.governanceWalletAddress !== wallet) throw new Error('Đã liên kết ví khác; cần quy trình thu hồi riêng trước khi thay.');
    if (user.governanceWalletAddress === wallet) { console.log('Ví Regulatory đã liên kết.'); return; }
    const result = await users.updateOne({ id: user.id, role: 'regulatory', accountStatus: 'ACTIVE', governanceWalletAddress: null }, { $set: { governanceWalletAddress: wallet, updatedAt: new Date() }, $inc: { authVersion: 1 } });
    if (result.modifiedCount !== 1) throw new Error('Tài khoản đã thay đổi đồng thời; đối soát lại trước khi thử.');
    console.log('Đã liên kết ví Regulatory và thu hồi phiên cũ. Đăng nhập tại /governance/login.');
  } finally { provider.destroy(); }
}

linkRegulatoryWallet().catch(() => { console.error('Không liên kết được ví Regulatory. Kiểm tra tham số, quyền Vault và trạng thái tài khoản.'); process.exitCode = 1; }).finally(() => mongoose.disconnect());
