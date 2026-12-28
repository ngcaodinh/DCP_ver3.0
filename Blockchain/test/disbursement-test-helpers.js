import { network } from 'hardhat';

export const SEAT_ROLE = { None: 0, Chair: 1, Member: 2 };
export const DECISION_KIND = { Disbursement: 0, Arbitration: 1 };
export const FAR_DEADLINE = 4_000_000_000n;
export const DEFAULT_REASON =
  '0x2222222222222222222222222222222222222222222222222222222222222222';

/** Triển khai đầy đủ token, ranking, Ủy ban, Executor và Vault cho một test độc lập. */
export async function deployDisbursementFixture(options = {}) {
  const { ethers } = await network.create();
  const signers = await ethers.getSigners();
  const [
    admin,
    chair,
    member1,
    member2,
    member3,
    member4,
    requestCreator,
    finalizer,
    donor,
    beneficiary,
    daoFunder,
    regulatory,
    outsider
  ] = signers;
  const raisedAmount = options.raisedAmount ?? 100_000_000n;
  const initialVaultBalance =
    options.initialVaultBalance ?? 500_000_000n;

  const tokenFactory = await ethers.getContractFactory('DcpCharityToken');
  const token = await tokenFactory.deploy(admin.address);
  await token.waitForDeployment();

  const rankingFactory = await ethers.getContractFactory('DcpDonationRanking');
  const ranking = await rankingFactory.deploy(
    await token.getAddress(),
    admin.address
  );
  await ranking.waitForDeployment();

  const governanceFactory = await ethers.getContractFactory(
    'CommitteeGovernance'
  );
  const governance = await governanceFactory.deploy(admin.address);
  await governance.waitForDeployment();
  const members = [member1, member2, member3, member4];
  await governance.connect(admin).bootstrapSeats(
    [chair.address, ...members.map((member) => member.address)],
    [
      SEAT_ROLE.Chair,
      SEAT_ROLE.Member,
      SEAT_ROLE.Member,
      SEAT_ROLE.Member,
      SEAT_ROLE.Member
    ]
  );

  const executorFactory = await ethers.getContractFactory(
    'DisbursementExecutor'
  );
  const executor = await executorFactory.deploy(
    await token.getAddress(),
    await ranking.getAddress(),
    await governance.getAddress(),
    admin.address,
    requestCreator.address,
    finalizer.address,
    []
  );
  await executor.waitForDeployment();

  const vaultFactory = await ethers.getContractFactory(
    'EmergencyReserveVault'
  );
  const vault = await vaultFactory.deploy(
    await governance.getAddress(),
    await executor.getAddress(),
    admin.address,
    requestCreator.address,
    daoFunder.address,
    regulatory.address,
    finalizer.address,
    options.memberResponseTimeoutSeconds ?? 3_600n
  );
  await vault.waitForDeployment();

  await executor.connect(admin).setEmergencyVault(await vault.getAddress());
  await token
    .connect(admin)
    .grantDisbursementRole(await executor.getAddress());
  await token.connect(admin).grantMinterRole(admin.address);
  await ranking.connect(admin).grantProjectManagerRole(admin.address);
  await ranking.connect(admin).createProject(1n);
  await ranking.connect(admin).setProjectStatus(1n, 1);
  await token
    .connect(admin)
    .mintFromBackend(donor.address, raisedAmount, 'TEST-DONATION-1');
  await token.connect(donor).approve(await ranking.getAddress(), raisedAmount);
  await ranking.connect(donor).donate(1n, raisedAmount, false);

  if (initialVaultBalance > 0n) {
    await vault
      .connect(daoFunder)
      .fundVault(initialVaultBalance, ethers.id('DAO-FUND-1'));
  }

  return {
    ethers,
    token,
    ranking,
    governance,
    executor,
    vault,
    admin,
    chair,
    members,
    requestCreator,
    finalizer,
    donor,
    beneficiary,
    daoFunder,
    regulatory,
    outsider,
    raisedAmount,
    initialVaultBalance
  };
}

/** Tạo domain EIP-712 của CommitteeGovernance đang chạy trong fixture. */
async function committeeDomain(governance, ethers) {
  return {
    name: 'CommitteeGovernance',
    version: '1',
    chainId: (await ethers.provider.getNetwork()).chainId,
    verifyingContract: await governance.getAddress()
  };
}

/** Tạo domain EIP-712 riêng của DisbursementExecutor đang chạy trong fixture. */
async function executorDomain(executor, ethers) {
  return {
    name: 'DisbursementExecutor',
    version: '1',
    chainId: (await ethers.provider.getNetwork()).chainId,
    verifyingContract: await executor.getAddress()
  };
}

/** Ký quyết định cho Executor; cho phép test ghi đè domain để chứng minh chống replay. */
export async function signCommitteeDecision(
  fixture,
  decisionSigners,
  input
) {
  const types = {
    Vote: [
      { name: 'kind', type: 'uint8' },
      { name: 'subjectId', type: 'bytes32' },
      { name: 'approved', type: 'bool' },
      { name: 'reasonHash', type: 'bytes32' },
      { name: 'committeeEpoch', type: 'uint64' },
      { name: 'nonce', type: 'uint256' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
  const epoch = await fixture.governance.committeeEpoch();
  const nonceBase = input.nonceBase ?? 0n;
  const domain = {
    ...(await executorDomain(fixture.executor, fixture.ethers)),
    ...(input.domainOverride ?? {})
  };
  const signatures = [];
  for (let index = 0; index < decisionSigners.length; index += 1) {
    const signer = decisionSigners[index];
    const nonce = nonceBase + BigInt(index);
    const value = {
      kind: input.kind,
      subjectId: input.subjectId,
      approved: input.approved,
      reasonHash: input.reasonHash,
      committeeEpoch: epoch,
      nonce,
      deadline: FAR_DEADLINE
    };
    const signature = await signer.signTypedData(
      domain,
      types,
      value
    );
    signatures.push({
      signer: signer.address,
      nonce,
      deadline: FAR_DEADLINE,
      signature
    });
  }
  return signatures;
}

/** Tạo hồ sơ, chờ block đã cam kết và bốc Ủy viên cho test Luồng 2. */
export async function createAndDrawEmergency(
  fixture,
  amount,
  vendorRef = fixture.ethers.id('VENDOR-1')
) {
  const requestId = await fixture.vault
    .connect(fixture.requestCreator)
    .createEmergencyRequest.staticCall(1n, amount, vendorRef);
  await fixture.vault
    .connect(fixture.requestCreator)
    .createEmergencyRequest(1n, amount, vendorRef);
  // Mine đủ 30 block để giao dịch draw nằm sau drawBlock đã cam kết.
  await fixture.ethers.provider.send('hardhat_mine', ['0x1e']);
  await fixture.vault.connect(fixture.outsider).drawMember(requestId);
  return {
    requestId,
    request: await fixture.vault.getRequest(requestId),
    vendorRef
  };
}

/** Tìm signer Hardhat tương ứng với địa chỉ đã được bốc. */
export function findSignerByAddress(fixture, address) {
  return [fixture.chair, ...fixture.members, fixture.regulatory].find(
    (signer) => signer.address.toLowerCase() === address.toLowerCase()
  );
}

/** Ký EmergencyApproval; domainOverride chỉ dùng cho test âm chống replay khác domain. */
export async function signEmergencyApproval(
  fixture,
  signer,
  requestId,
  request,
  nonce,
  deadline = FAR_DEADLINE,
  domainOverride = {}
) {
  const domain = {
    name: 'EmergencyReserveVault',
    version: '1',
    chainId: (await fixture.ethers.provider.getNetwork()).chainId,
    verifyingContract: await fixture.vault.getAddress(),
    ...domainOverride
  };
  const types = {
    EmergencyApproval: [
      { name: 'requestId', type: 'uint256' },
      { name: 'projectId', type: 'uint256' },
      { name: 'amount', type: 'uint256' },
      { name: 'vendorRef', type: 'bytes32' },
      { name: 'drawnMember', type: 'address' },
      { name: 'committeeEpoch', type: 'uint64' },
      { name: 'nonce', type: 'uint256' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
  const value = {
    requestId,
    projectId: request.projectId,
    amount: request.amount,
    vendorRef: request.vendorRef,
    drawnMember: request.drawnMember,
    committeeEpoch: await fixture.governance.committeeEpoch(),
    nonce,
    deadline
  };
  return {
    signer: signer.address,
    nonce,
    deadline,
    signature: await signer.signTypedData(domain, types, value)
  };
}

/** Ký typed data EmergencyCancellation để giải phóng khoản giữ chỗ khi PayOS thất bại. */
export async function signEmergencyCancellation(
  fixture,
  signer,
  requestId,
  request,
  reasonHash,
  nonce,
  deadline = FAR_DEADLINE
) {
  const domain = {
    name: 'EmergencyReserveVault',
    version: '1',
    chainId: (await fixture.ethers.provider.getNetwork()).chainId,
    verifyingContract: await fixture.vault.getAddress()
  };
  const types = {
    EmergencyCancellation: [
      { name: 'requestId', type: 'uint256' },
      { name: 'projectId', type: 'uint256' },
      { name: 'amount', type: 'uint256' },
      { name: 'vendorRef', type: 'bytes32' },
      { name: 'drawnMember', type: 'address' },
      { name: 'committeeEpoch', type: 'uint64' },
      { name: 'reasonHash', type: 'bytes32' },
      { name: 'nonce', type: 'uint256' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
  const value = {
    requestId,
    projectId: request.projectId,
    amount: request.amount,
    vendorRef: request.vendorRef,
    drawnMember: request.drawnMember,
    committeeEpoch: request.committeeEpoch,
    reasonHash,
    nonce,
    deadline
  };
  return {
    signer: signer.address,
    nonce,
    deadline,
    signature: await signer.signTypedData(domain, types, value)
  };
}

/** Ký typed data EmergencyRecovery cho roster hoặc regulatory đang có quyền tại thời điểm khôi phục. */
export async function signEmergencyRecovery(
  fixture,
  signer,
  requestId,
  request,
  reasonHash,
  recoveryCommitteeEpoch,
  nonce,
  deadline = FAR_DEADLINE
) {
  const domain = {
    name: 'EmergencyReserveVault',
    version: '1',
    chainId: (await fixture.ethers.provider.getNetwork()).chainId,
    verifyingContract: await fixture.vault.getAddress()
  };
  const types = {
    EmergencyRecovery: [
      { name: 'requestId', type: 'uint256' },
      { name: 'projectId', type: 'uint256' },
      { name: 'amount', type: 'uint256' },
      { name: 'vendorRef', type: 'bytes32' },
      { name: 'drawnMember', type: 'address' },
      { name: 'approvalCommitteeEpoch', type: 'uint64' },
      { name: 'recoveryCommitteeEpoch', type: 'uint64' },
      { name: 'reasonHash', type: 'bytes32' },
      { name: 'nonce', type: 'uint256' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
  const value = {
    requestId,
    projectId: request.projectId,
    amount: request.amount,
    vendorRef: request.vendorRef,
    drawnMember: request.drawnMember,
    approvalCommitteeEpoch: request.committeeEpoch,
    recoveryCommitteeEpoch,
    reasonHash,
    nonce,
    deadline
  };
  return {
    signer: signer.address,
    nonce,
    deadline,
    signature: await signer.signTypedData(domain, types, value)
  };
}

/** Ký đủ bộ ba Chủ tịch, Ủy viên được bốc và cơ quan giám sát. */
export async function buildEmergencySignatures(
  fixture,
  requestId,
  request,
  nonceBase = 0n,
  deadline = FAR_DEADLINE
) {
  const drawnMember = findSignerByAddress(fixture, request.drawnMember);
  const chairSignature = await signEmergencyApproval(
    fixture,
    fixture.chair,
    requestId,
    request,
    nonceBase,
    deadline
  );
  const memberSignature = await signEmergencyApproval(
    fixture,
    drawnMember,
    requestId,
    request,
    nonceBase + 1n,
    deadline
  );
  const regulatorySignature = await signEmergencyApproval(
    fixture,
    fixture.regulatory,
    requestId,
    request,
    nonceBase + 2n,
    deadline
  );
  return { chairSignature, memberSignature, regulatorySignature };
}

/** Tạm dừng CommitteeGovernance bằng ba chữ ký ghế hợp lệ. */
export async function pauseGovernance(fixture, nonceBase = 10_000n) {
  const types = {
    EmergencyPause: [
      { name: 'shouldPause', type: 'bool' },
      { name: 'pauseContext', type: 'uint40' },
      { name: 'committeeEpoch', type: 'uint64' },
      { name: 'pauseSequence', type: 'uint64' },
      { name: 'nonce', type: 'uint256' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
  const pauseSigners = fixture.members.slice(0, 3);
  const signatures = [];
  for (let index = 0; index < pauseSigners.length; index += 1) {
    const signer = pauseSigners[index];
    const nonce = nonceBase + BigInt(index);
    const value = {
      shouldPause: true,
      pauseContext: 0,
      committeeEpoch: await fixture.governance.committeeEpoch(),
      pauseSequence: await fixture.governance.pauseSequence(),
      nonce,
      deadline: FAR_DEADLINE
    };
    signatures.push({
      signer: signer.address,
      nonce,
      deadline: FAR_DEADLINE,
      signature: await signer.signTypedData(
        await committeeDomain(fixture.governance, fixture.ethers),
        types,
        value
      )
    });
  }
  await fixture.governance
    .connect(fixture.outsider)
    .setPaused(true, signatures);
}
