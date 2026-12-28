import hardhatRuntimeEnvironment from 'hardhat';
import { ethers } from 'ethers';
import fileSystem from 'node:fs/promises';
import path from 'node:path';

const AMOY_CHAIN_ID = 80_002n;
const ZERO_ADDRESS = ethers.ZeroAddress;
const MAX_LEGACY_REQUESTS = 10_000n;
const MAX_HISTORICAL_DISBURSEMENTS = 100;
const EVENT_QUERY_CHUNK_SIZE = 5_000;
const MIN_MEMBER_RESPONSE_TIMEOUT_SECONDS = 60n;
const MAX_MEMBER_RESPONSE_TIMEOUT_SECONDS = 14_400n;
const LEGACY_REQUEST_STATUS = {
  Pending: 1n,
  Approved: 2n,
  Executing: 3n,
  Completed: 4n
};

/** Lấy Hardhat runtime tương thích với định dạng export hiện tại. */
function getHardhatRuntime() {
  const runtimeModule = hardhatRuntimeEnvironment ?? {};
  return runtimeModule.default ?? runtimeModule;
}

/** Đọc biến môi trường bắt buộc mà không ghi giá trị nhạy cảm ra log. */
function getRequiredEnvironmentVariable(variableName) {
  const variableValue = process.env[variableName]?.trim();
  if (!variableValue) {
    throw new Error(`Thiếu biến môi trường bắt buộc: ${variableName}`);
  }
  return variableValue;
}

/** Đọc và chuẩn hóa một địa chỉ bắt buộc. */
function getRequiredAddress(variableName) {
  const address = getRequiredEnvironmentVariable(variableName);
  if (!ethers.isAddress(address) || address === ZERO_ADDRESS) {
    throw new Error(`Địa chỉ không hợp lệ trong biến: ${variableName}`);
  }
  return ethers.getAddress(address);
}

/** Đọc một số nguyên dương bắt buộc mà không chấp nhận số thực hoặc ký hiệu mơ hồ. */
function getRequiredPositiveBigInt(variableName) {
  const rawValue = getRequiredEnvironmentVariable(variableName);
  if (!/^\d+$/.test(rawValue)) {
    throw new Error(`Biến ${variableName} phải là số nguyên dương.`);
  }
  const value = BigInt(rawValue);
  if (value === 0n) {
    throw new Error(`Biến ${variableName} phải lớn hơn 0.`);
  }
  return value;
}

/** Đọc block number dương và bảo đảm có thể truyền an toàn cho JSON-RPC của ethers. */
function getRequiredBlockNumber(variableName) {
  const value = getRequiredPositiveBigInt(variableName);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Biến ${variableName} vượt miền block number an toàn.`);
  }
  return Number(value);
}

/** Đọc timeout phản hồi trong biên an toàn mà contract cưỡng chế. */
function getMemberResponseTimeoutSeconds() {
  const value = getRequiredPositiveBigInt(
    'EMERGENCY_MEMBER_RESPONSE_TIMEOUT_SECONDS'
  );
  if (
    value < MIN_MEMBER_RESPONSE_TIMEOUT_SECONDS ||
    value > MAX_MEMBER_RESPONSE_TIMEOUT_SECONDS
  ) {
    throw new Error(
      'EMERGENCY_MEMBER_RESPONSE_TIMEOUT_SECONDS phải nằm trong khoảng 60–14400 giây.'
    );
  }
  return value;
}

/** Đọc manifest Completed của hợp đồng cũ và chuẩn hóa thành các tuple constructor. */
function getHistoricalDisbursementManifest() {
  const rawManifest = getRequiredEnvironmentVariable(
    'DISBURSEMENT_HISTORICAL_MIGRATION_JSON'
  );
  let parsedManifest;
  try {
    parsedManifest = JSON.parse(rawManifest);
  } catch {
    throw new Error('DISBURSEMENT_HISTORICAL_MIGRATION_JSON không phải JSON hợp lệ.');
  }
  if (!Array.isArray(parsedManifest)) {
    throw new Error('DISBURSEMENT_HISTORICAL_MIGRATION_JSON phải là một mảng.');
  }
  if (parsedManifest.length > MAX_HISTORICAL_DISBURSEMENTS) {
    throw new Error(
      `Manifest migration vượt trần ${MAX_HISTORICAL_DISBURSEMENTS} bản ghi.`
    );
  }

  const legacyRequestIds = new Set();
  const transactionIds = new Set();
  const entries = parsedManifest.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Bản ghi migration #${index + 1} không hợp lệ.`);
    }
    const normalizedEntry = {
      legacyRequestId: parsePositiveManifestValue(
        entry.legacyRequestId,
        'legacyRequestId',
        index
      ),
      projectId: parsePositiveManifestValue(entry.projectId, 'projectId', index),
      amount: parsePositiveManifestValue(entry.amount, 'amount', index),
      transactionId: parsePositiveManifestValue(
        entry.transactionId,
        'transactionId',
        index
      )
    };
    const legacyKey = normalizedEntry.legacyRequestId.toString();
    const transactionKey = normalizedEntry.transactionId.toString();
    if (legacyRequestIds.has(legacyKey)) {
      throw new Error(`Trùng legacyRequestId trong manifest: ${legacyKey}`);
    }
    if (transactionIds.has(transactionKey)) {
      throw new Error(`Trùng transactionId trong manifest: ${transactionKey}`);
    }
    legacyRequestIds.add(legacyKey);
    transactionIds.add(transactionKey);
    return normalizedEntry;
  });

  entries.sort((left, right) =>
    left.legacyRequestId < right.legacyRequestId ? -1 : 1
  );
  return entries;
}

/** Chuẩn hóa một trường manifest sang bigint dương để không mất chính xác số token. */
function parsePositiveManifestValue(value, fieldName, index) {
  if (
    (typeof value !== 'string' && typeof value !== 'number') ||
    (typeof value === 'number' && !Number.isSafeInteger(value)) ||
    !/^\d+$/.test(String(value))
  ) {
    throw new Error(`Trường ${fieldName} tại bản ghi #${index + 1} không hợp lệ.`);
  }
  const normalizedValue = BigInt(value);
  if (normalizedValue === 0n) {
    throw new Error(`Trường ${fieldName} tại bản ghi #${index + 1} phải lớn hơn 0.`);
  }
  return normalizedValue;
}

/** Đọc event hoàn tất theo từng đoạn block để không phụ thuộc giới hạn eth_getLogs của RPC công cộng. */
async function readLegacyExecutionEvents(
  legacyContract,
  deploymentBlock,
  snapshotBlock
) {
  const executionByRequestId = new Map();
  const filter = legacyContract.filters.DisbursementExecuted();
  for (
    let fromBlock = deploymentBlock;
    fromBlock <= snapshotBlock;
    fromBlock += EVENT_QUERY_CHUNK_SIZE
  ) {
    const toBlock = Math.min(
      fromBlock + EVENT_QUERY_CHUNK_SIZE - 1,
      snapshotBlock
    );
    const events = await legacyContract.queryFilter(filter, fromBlock, toBlock);
    for (const event of events) {
      const requestId = BigInt(event.args.requestId);
      const requestKey = requestId.toString();
      if (executionByRequestId.has(requestKey)) {
        throw new Error(`Request cũ ${requestId} có nhiều event hoàn tất.`);
      }
      executionByRequestId.set(requestKey, {
        projectId: BigInt(event.args.projectId),
        amount: BigInt(event.args.amount),
        transactionId: BigInt(event.args.transactionId)
      });
    }
  }
  return executionByRequestId;
}

/** Chỉ cho script chạy trên Polygon Amoy để tránh cấp quyền nhầm mạng. */
async function assertAmoyNetwork(provider, networkName) {
  if (networkName.toLowerCase() !== 'amoy') {
    throw new Error(`Script chỉ cho phép network amoy, nhận được: ${networkName}`);
  }
  const network = await provider.getNetwork();
  if (network.chainId !== AMOY_CHAIN_ID) {
    throw new Error(
      `Sai chainId: cần ${AMOY_CHAIN_ID}, nhận được ${network.chainId}`
    );
  }
}

/** Xác minh địa chỉ phụ thuộc đã có bytecode trên đúng RPC đang deploy. */
async function assertContractAddress(provider, label, address) {
  if ((await provider.getCode(address)) === '0x') {
    throw new Error(`${label} không có bytecode tại ${address}`);
  }
}

/** Đối chiếu manifest với mọi request cũ và chặn cutover khi còn hồ sơ đang mở. */
async function validateHistoricalMigration(
  provider,
  legacyAddress,
  legacyArtifact,
  manifest,
  deploymentBlock
) {
  const legacyContract = new ethers.Contract(
    legacyAddress,
    legacyArtifact.abi,
    provider
  );
  const snapshotBlock = await provider.getBlockNumber();
  if (deploymentBlock > snapshotBlock) {
    throw new Error('LEGACY_MULTISIG_DEPLOYMENT_BLOCK nằm sau block hiện tại.');
  }
  if (!(await legacyContract.paused({ blockTag: snapshotBlock }))) {
    throw new Error('MultisigDisbursement cũ phải được pause trước khi chụp sổ cutover.');
  }

  const manifestByRequestId = new Map(
    manifest.map((entry) => [entry.legacyRequestId.toString(), entry])
  );
  const completedEntries = [];
  let completedCount = 0;
  let reachedEnd = false;
  for (let requestId = 1n; requestId <= MAX_LEGACY_REQUESTS; requestId += 1n) {
    // Request ID của hợp đồng cũ tăng tuần tự, nên bản ghi đầu tiên không tồn tại là điểm cuối tất định.
    const request = await legacyContract.getRequest(requestId, {
      blockTag: snapshotBlock
    });
    if (!request.exists) {
      reachedEnd = true;
      break;
    }

    const status = BigInt(request.status);
    if (
      status === LEGACY_REQUEST_STATUS.Pending ||
      status === LEGACY_REQUEST_STATUS.Approved ||
      status === LEGACY_REQUEST_STATUS.Executing
    ) {
      throw new Error(`Request cũ ${requestId} vẫn đang mở ở status ${status}.`);
    }

    const manifestEntry = manifestByRequestId.get(requestId.toString());
    if (status === LEGACY_REQUEST_STATUS.Completed) {
      if (!manifestEntry) {
        throw new Error(`Thiếu request Completed ${requestId} trong manifest migration.`);
      }
      if (
        manifestEntry.projectId !== BigInt(request.projectId) ||
        manifestEntry.amount !== BigInt(request.amount)
      ) {
        throw new Error(`Manifest không khớp projectId/amount của request cũ ${requestId}.`);
      }
      completedEntries.push(manifestEntry);
      completedCount += 1;
    } else if (manifestEntry) {
      throw new Error(`Manifest chứa request ${requestId} không ở trạng thái Completed.`);
    }
  }
  if (!reachedEnd) {
    throw new Error(`Vượt trần ${MAX_LEGACY_REQUESTS} request khi kiểm tra migration.`);
  }
  if (completedCount !== manifest.length) {
    throw new Error('Manifest chứa legacyRequestId không tồn tại trên hợp đồng cũ.');
  }

  // Không quét eth_getLogs khi hợp đồng chưa từng có request; request ID tăng tuần tự
  // nên bản ghi #1 không tồn tại đã đủ chứng minh không thể có event hoàn tất hợp lệ.
  if (completedCount > 0) {
    const executionByRequestId = await readLegacyExecutionEvents(
      legacyContract,
      deploymentBlock,
      snapshotBlock
    );
    for (const entry of completedEntries) {
      const execution = executionByRequestId.get(
        entry.legacyRequestId.toString()
      );
      if (!execution) {
        throw new Error(
          `Không tìm thấy event hoàn tất của request cũ ${entry.legacyRequestId}.`
        );
      }
      if (
        execution.projectId !== entry.projectId ||
        execution.amount !== entry.amount ||
        execution.transactionId !== entry.transactionId
      ) {
        throw new Error(
          `Manifest không khớp event hoàn tất của request cũ ${entry.legacyRequestId}.`
        );
      }
    }
    if (executionByRequestId.size !== completedCount) {
      throw new Error('Số event hoàn tất của hợp đồng cũ không khớp manifest migration.');
    }
  }
  return snapshotBlock;
}

/** Xác minh source theo best-effort vì lỗi explorer không được che mất deploy thành công. */
async function verifyContractOnExplorer(
  contractName,
  contractAddress,
  constructorArguments
) {
  try {
    const hardhatModule = await import('hardhat');
    await hardhatModule.default.run('verify:verify', {
      address: contractAddress,
      constructorArguments
    });
    console.log(`${contractName} đã được xác minh trên explorer.`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`Không thể xác minh ${contractName} ngay: ${message}`);
  }
}

/** Deploy Executor và Vault, nối dây một lần rồi chỉ cấp quyền burn cho Executor. */
async function deployDisbursementGovernance() {
  const hardhatRuntime = getHardhatRuntime();
  const networkName =
    process.env.HARDHAT_NETWORK ?? hardhatRuntime.network?.name ?? 'unknown';
  const provider = new ethers.JsonRpcProvider(
    getRequiredEnvironmentVariable('AMOY_RPC_URL')
  );
  await assertAmoyNetwork(provider, networkName);

  const deployer = new ethers.Wallet(
    getRequiredEnvironmentVariable('DEPLOYER_PRIVATE_KEY'),
    provider
  );
  const deployerAddress = await deployer.getAddress();
  const charityTokenAddress = getRequiredAddress('CHARITY_TOKEN_ADDRESS');
  const donationRankingAddress = getRequiredAddress(
    'DONATION_RANKING_ADDRESS'
  );
  const committeeGovernanceAddress = getRequiredAddress(
    'COMMITTEE_GOVERNANCE_ADDRESS'
  );
  const auditorStakingAddress = getRequiredAddress('AUDITOR_STAKING_ADDRESS');
  const legacyMultisigAddress = getRequiredAddress(
    'LEGACY_MULTISIG_DISBURSEMENT_ADDRESS'
  );
  const legacyDeploymentBlock = getRequiredBlockNumber(
    'LEGACY_MULTISIG_DEPLOYMENT_BLOCK'
  );
  const adminAddress = getRequiredAddress('DISBURSEMENT_ADMIN_ADDRESS');
  const requestCreatorAddress = getRequiredAddress(
    'DISBURSEMENT_REQUEST_CREATOR_ADDRESS'
  );
  const finalizerAddress = getRequiredAddress(
    'DISBURSEMENT_FINALIZER_ADDRESS'
  );
  const daoFunderAddress = getRequiredAddress('EMERGENCY_DAO_FUNDER_ADDRESS');
  const regulatoryApproverAddress = getRequiredAddress(
    'EMERGENCY_REGULATORY_APPROVER_ADDRESS'
  );
  const memberResponseTimeoutSeconds = getMemberResponseTimeoutSeconds();
  const historicalDisbursements = getHistoricalDisbursementManifest();

  // Khóa regulatory phải độc lập với các vai vận hành của Vault theo Plan D3.
  const operationalAddresses = new Set([
    adminAddress,
    requestCreatorAddress,
    finalizerAddress,
    daoFunderAddress
  ]);
  if (operationalAddresses.has(regulatoryApproverAddress)) {
    throw new Error(
      'Ví regulatory không được trùng admin, request creator, finalizer hoặc DAO funder.'
    );
  }

  await Promise.all([
    assertContractAddress(provider, 'DcpCharityToken', charityTokenAddress),
    assertContractAddress(
      provider,
      'DcpDonationRanking',
      donationRankingAddress
    ),
    assertContractAddress(
      provider,
      'CommitteeGovernance',
      committeeGovernanceAddress
    ),
    assertContractAddress(
      provider,
      'MultisigDisbursement cũ',
      legacyMultisigAddress
    )
  ]);

  const [tokenArtifact, governanceArtifact, legacyArtifact] = await Promise.all([
    hardhatRuntime.artifacts.readArtifact('DcpCharityToken'),
    hardhatRuntime.artifacts.readArtifact('CommitteeGovernance'),
    hardhatRuntime.artifacts.readArtifact('MultisigDisbursement')
  ]);
  const cutoverSnapshotBlock = await validateHistoricalMigration(
    provider,
    legacyMultisigAddress,
    legacyArtifact,
    historicalDisbursements,
    legacyDeploymentBlock
  );
  const token = new ethers.Contract(
    charityTokenAddress,
    tokenArtifact.abi,
    deployer
  );
  const governance = new ethers.Contract(
    committeeGovernanceAddress,
    governanceArtifact.abi,
    deployer
  );
  const defaultAdminRole = ethers.ZeroHash;
  const bindingAbi = ['function disbursementExecutor() view returns (address)', 'function setDisbursementExecutor(address)', 'function hasRole(bytes32,address) view returns (bool)'];
  const ranking = new ethers.Contract(donationRankingAddress, bindingAbi, deployer);
  const staking = new ethers.Contract(auditorStakingAddress, [...bindingAbi, 'function stakeToken() view returns (address)'], deployer);
  // Kiểm phiên bản H2 và quyền nối dây trước bất kỳ giao dịch deploy nào; contract cũ không nâng cấp tự động được.
  const [rankingExecutor, stakingExecutor, rankingAdmin, stakingAdmin, stakingToken] = await Promise.all([
    ranking.disbursementExecutor(), staking.disbursementExecutor(), ranking.hasRole(defaultAdminRole, deployerAddress), staking.hasRole(defaultAdminRole, deployerAddress), staking.stakeToken()
  ]);
  if (rankingExecutor !== ZERO_ADDRESS || stakingExecutor !== ZERO_ADDRESS || !rankingAdmin || !stakingAdmin || ethers.getAddress(stakingToken) !== charityTokenAddress) {
    throw new Error('Ranking/Staking phải là phiên bản H2 chưa nối Executor, cùng token và deployer có quyền nối dây.');
  }
  const [
    deployerIsTokenAdmin,
    governancePaused,
    committeeEpoch,
    regulatorySeat
  ] =
    await Promise.all([
      token.hasRole(defaultAdminRole, deployerAddress),
      governance.paused(),
      governance.committeeEpoch(),
      governance.seatOf(regulatoryApproverAddress)
    ]);
  if (!deployerIsTokenAdmin) {
    throw new Error(
      'Deployer phải giữ DEFAULT_ADMIN_ROLE của DcpCharityToken để cấp quyền cho Executor.'
    );
  }
  if (governancePaused) {
    throw new Error('CommitteeGovernance đang pause; từ chối tạo cấu hình không thể vận hành.');
  }
  if (committeeEpoch === 0n) {
    throw new Error('CommitteeGovernance chưa bootstrap roster 1 Chủ tịch + 4 Thành viên.');
  }
  const [committeeSeats, committeeRoles] = await governance.getSeats();
  const uniqueSeats = new Set(
    committeeSeats.map((seat) => ethers.getAddress(seat))
  );
  const chairCount = committeeRoles.filter((role) => role === 1n).length;
  const memberCount = committeeRoles.filter((role) => role === 2n).length;
  if (
    uniqueSeats.size !== 5 ||
    uniqueSeats.has(ZERO_ADDRESS) ||
    chairCount !== 1 ||
    memberCount !== 4
  ) {
    throw new Error('Roster CommitteeGovernance không đúng 1 Chủ tịch + 4 Thành viên riêng biệt.');
  }
  if (regulatorySeat !== 0n) {
    throw new Error('Ví regulatory phải độc lập và không được giữ ghế CommitteeGovernance.');
  }

  console.log(`Network: ${networkName} (${AMOY_CHAIN_ID})`);
  console.log(`Deployer: ${deployerAddress}`);
  console.log(`DcpCharityToken: ${charityTokenAddress}`);
  console.log(`DcpDonationRanking: ${donationRankingAddress}`);
  console.log(`CommitteeGovernance hiện hữu: ${committeeGovernanceAddress}`);
  console.log(`MultisigDisbursement cũ: ${legacyMultisigAddress}`);
  console.log(`Block snapshot cutover: ${cutoverSnapshotBlock}`);
  console.log(`Số request Completed được nhập: ${historicalDisbursements.length}`);

  const executorArguments = [
    charityTokenAddress,
    donationRankingAddress,
    committeeGovernanceAddress,
    deployerAddress,
    requestCreatorAddress,
    finalizerAddress,
    historicalDisbursements.map((entry) => [
      entry.legacyRequestId,
      entry.projectId,
      entry.amount,
      entry.transactionId
    ])
  ];
  const executorArtifact = await hardhatRuntime.artifacts.readArtifact(
    'DisbursementExecutor'
  );
  const executor = await new ethers.ContractFactory(
    executorArtifact.abi,
    executorArtifact.bytecode,
    deployer
  ).deploy(...executorArguments);
  const executorDeploymentTransaction = executor.deploymentTransaction();
  const executorReceipt = executorDeploymentTransaction
    ? await executorDeploymentTransaction.wait()
    : null;
  const executorAddress = await executor.getAddress();
  console.log(`DisbursementExecutor deployed: ${executorAddress}`);

  const vaultArguments = [
    committeeGovernanceAddress,
    executorAddress,
    adminAddress,
    requestCreatorAddress,
    daoFunderAddress,
    regulatoryApproverAddress,
    finalizerAddress,
    memberResponseTimeoutSeconds
  ];
  const vaultArtifact = await hardhatRuntime.artifacts.readArtifact(
    'EmergencyReserveVault'
  );
  const vault = await new ethers.ContractFactory(
    vaultArtifact.abi,
    vaultArtifact.bytecode,
    deployer
  ).deploy(...vaultArguments);
  const vaultDeploymentTransaction = vault.deploymentTransaction();
  const vaultReceipt = vaultDeploymentTransaction
    ? await vaultDeploymentTransaction.wait()
    : null;
  const vaultAddress = await vault.getAddress();
  console.log(`EmergencyReserveVault deployed: ${vaultAddress}`);

  const regulatoryRole = await vault.REGULATORY_APPROVER_ROLE();
  const [regulatoryRoleAdmin, regulatoryRoleAssigned] = await Promise.all([
    vault.getRoleAdmin(regulatoryRole),
    vault.hasRole(regulatoryRole, regulatoryApproverAddress)
  ]);
  if (
    regulatoryRoleAdmin !== regulatoryRole ||
    !regulatoryRoleAssigned
  ) {
    throw new Error(
      'Vault chưa cách ly đúng quyền quản trị của REGULATORY_APPROVER_ROLE.'
    );
  }

  const wireTransaction = await executor.setEmergencyVault(vaultAddress);
  const wireReceipt = await wireTransaction.wait();
  const wireRankingReceipt = await (await ranking.setDisbursementExecutor(executorAddress)).wait();
  const wireStakingReceipt = await (await staking.setDisbursementExecutor(executorAddress)).wait();
  const wireExecutorStakingReceipt = await (await executor.setAuditorStaking(auditorStakingAddress)).wait();
  const disbursementRole = await token.disbursementRole();
  const finalCutoverSnapshotBlock = await validateHistoricalMigration(
    provider,
    legacyMultisigAddress,
    legacyArtifact,
    historicalDisbursements,
    legacyDeploymentBlock
  );
  let revokeLegacyReceipt = null;
  if (await token.hasRole(disbursementRole, legacyMultisigAddress)) {
    const revokeLegacyTransaction = await token.revokeDisbursementRole(
      legacyMultisigAddress
    );
    revokeLegacyReceipt = await revokeLegacyTransaction.wait();
  }
  if (await token.hasRole(disbursementRole, legacyMultisigAddress)) {
    throw new Error('MultisigDisbursement cũ vẫn còn DISBURSEMENT_ROLE.');
  }

  let grantReceipt = null;
  if (!(await token.hasRole(disbursementRole, executorAddress))) {
    const grantTransaction = await token.grantDisbursementRole(executorAddress);
    grantReceipt = await grantTransaction.wait();
  }
  if (!(await token.hasRole(disbursementRole, executorAddress))) {
    throw new Error('Executor chưa nhận DISBURSEMENT_ROLE sau giao dịch cấp quyền.');
  }
  if (await token.hasRole(disbursementRole, vaultAddress)) {
    throw new Error('Vault không được phép giữ DISBURSEMENT_ROLE.');
  }

  let grantAdminReceipt = null;
  let renounceBootstrapAdminReceipt = null;
  if (adminAddress !== deployerAddress) {
    const grantAdminTransaction = await executor.grantRole(
      defaultAdminRole,
      adminAddress
    );
    grantAdminReceipt = await grantAdminTransaction.wait();
    if (!(await executor.hasRole(defaultAdminRole, adminAddress))) {
      throw new Error('Admin cuối chưa nhận DEFAULT_ADMIN_ROLE của Executor.');
    }

    const renounceTransaction = await executor.renounceRole(
      defaultAdminRole,
      deployerAddress
    );
    renounceBootstrapAdminReceipt = await renounceTransaction.wait();
    if (await executor.hasRole(defaultAdminRole, deployerAddress)) {
      throw new Error('Deployer chưa từ bỏ quyền bootstrap của Executor.');
    }
  }

  if ((await executor.emergencyVault()) !== vaultAddress) {
    throw new Error('Executor chưa được nối đúng EmergencyReserveVault.');
  }

  const deployment = {
    network: networkName,
    chainId: AMOY_CHAIN_ID.toString(),
    deployedAt: new Date().toISOString(),
    deployerAddress,
    charityTokenAddress,
    donationRankingAddress,
    committeeGovernanceAddress,
    auditorStakingAddress,
    legacyMultisigDisbursementAddress: legacyMultisigAddress,
    legacyMultisigDeploymentBlock: legacyDeploymentBlock,
    cutoverSnapshotBlock,
    finalCutoverSnapshotBlock,
    disbursementExecutorAddress: executorAddress,
    emergencyReserveVaultAddress: vaultAddress,
    memberResponseTimeoutSeconds: memberResponseTimeoutSeconds.toString(),
    historicalDisbursements: historicalDisbursements.map((entry) => ({
      legacyRequestId: entry.legacyRequestId.toString(),
      projectId: entry.projectId.toString(),
      amount: entry.amount.toString(),
      transactionId: entry.transactionId.toString()
    })),
    roles: {
      adminAddress,
      executorBootstrapAdminAddress: deployerAddress,
      requestCreatorAddress,
      finalizerAddress,
      daoFunderAddress,
      regulatoryApproverAddress
    },
    transactions: {
      executorDeployment: executorDeploymentTransaction?.hash ?? null,
      vaultDeployment: vaultDeploymentTransaction?.hash ?? null,
      wireVault: wireTransaction.hash,
      wireRanking: wireRankingReceipt?.hash ?? null,
      wireStaking: wireStakingReceipt?.hash ?? null,
      wireExecutorStaking: wireExecutorStakingReceipt?.hash ?? null,
      revokeLegacyDisbursementRole: revokeLegacyReceipt?.hash ?? null,
      grantDisbursementRole: grantReceipt?.hash ?? null,
      grantFinalAdmin: grantAdminReceipt?.hash ?? null,
      renounceBootstrapAdmin: renounceBootstrapAdminReceipt?.hash ?? null
    },
    blocks: {
      executorDeployment: executorReceipt?.blockNumber ?? null,
      vaultDeployment: vaultReceipt?.blockNumber ?? null,
      wireVault: wireReceipt?.blockNumber ?? null,
      revokeLegacyDisbursementRole: revokeLegacyReceipt?.blockNumber ?? null,
      grantDisbursementRole: grantReceipt?.blockNumber ?? null,
      grantFinalAdmin: grantAdminReceipt?.blockNumber ?? null,
      renounceBootstrapAdmin:
        renounceBootstrapAdminReceipt?.blockNumber ?? null
    }
  };
  const deploymentPath = path.join(
    process.cwd(),
    'deployments',
    `${networkName}-disbursement-governance.json`
  );
  await fileSystem.mkdir(path.dirname(deploymentPath), { recursive: true });
  await fileSystem.writeFile(
    deploymentPath,
    `${JSON.stringify(deployment, null, 2)}\n`,
    'utf8'
  );
  console.log(`Deployment info saved: ${deploymentPath}`);

  await verifyContractOnExplorer(
    'DisbursementExecutor',
    executorAddress,
    executorArguments
  );
  await verifyContractOnExplorer(
    'EmergencyReserveVault',
    vaultAddress,
    vaultArguments
  );
}

deployDisbursementGovernance().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Deploy luồng giải ngân thất bại: ${message}`);
  process.exitCode = 1;
});
