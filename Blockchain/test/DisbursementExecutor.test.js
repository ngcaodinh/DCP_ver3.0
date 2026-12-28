import { expect } from 'chai';
import {
  DECISION_KIND,
  DEFAULT_REASON,
  deployDisbursementFixture,
  signCommitteeDecision
} from './disbursement-test-helpers.js';

const MAX_CREATE_NORMAL_REQUEST_GAS = 240_000n;
const MAX_APPROVE_NORMAL_REQUEST_GAS = 175_000n;
const MAX_FINALIZE_NORMAL_REQUEST_GAS = 190_000n;
const MAX_FREEZE_PROJECT_GAS = 255_000n;

/** Tạo hồ sơ giải ngân thường chuẩn cho các test Executor. */
async function createNormalRequest(fixture, amount = 10_000_000n) {
  const requestId = await fixture.executor
    .connect(fixture.requestCreator)
    .createDisbursementRequest.staticCall(
      1n,
      fixture.beneficiary.address,
      amount,
      'ipfs://evidence',
      0,
      ''
    );
  await fixture.executor
    .connect(fixture.requestCreator)
    .createDisbursementRequest(
      1n,
      fixture.beneficiary.address,
      amount,
      'ipfs://evidence',
      0,
      ''
    );
  return requestId;
}

/** Ký quyết định cho một hồ sơ giải ngân thường. */
async function signRequestDecision(
  fixture,
  requestId,
  signers,
  approved,
  nonceBase = 0n
) {
  return signCommitteeDecision(fixture, signers, {
    kind: DECISION_KIND.Disbursement,
    subjectId: await fixture.executor.disbursementSubjectId(requestId),
    approved,
    reasonHash: DEFAULT_REASON,
    nonceBase
  });
}

/** Ký quyết định hủy riêng cho hồ sơ đã Approved sau khi PayOS thất bại vĩnh viễn. */
async function signCancellationDecision(
  fixture,
  requestId,
  signers,
  reasonHash,
  nonceBase = 0n
) {
  return signCommitteeDecision(fixture, signers, {
    kind: DECISION_KIND.Disbursement,
    subjectId: await fixture.executor.disbursementCancellationSubjectId(
      requestId
    ),
    approved: false,
    reasonHash,
    nonceBase
  });
}

describe('DisbursementExecutor — trần vòng đời và quản trị Ủy ban', () => {
  it('từ chối native token trong constructor để không khóa ETH ngoài ý muốn', async () => {
    const fixture = await deployDisbursementFixture();
    const executorFactory = await fixture.ethers.getContractFactory(
      'DisbursementExecutor'
    );

    await expect(
      executorFactory.deploy(
        await fixture.token.getAddress(),
        await fixture.ranking.getAddress(),
        await fixture.governance.getAddress(),
        fixture.admin.address,
        fixture.requestCreator.address,
        fixture.finalizer.address,
        [],
        { value: 1n }
      )
    ).to.revert(fixture.ethers);
  });

  it('từ chối requestMode ngoài enum ngay tại biên ABI', async () => {
    const fixture = await deployDisbursementFixture();

    await expect(
      fixture.executor
        .connect(fixture.requestCreator)
        .createDisbursementRequest(
          1n,
          fixture.beneficiary.address,
          1n,
          'ipfs://invalid-mode',
          2,
          ''
        )
    ).to.be.revertedWithCustomError(fixture.executor, 'InvalidRequestMode');
  });

  it('chỉ yêu cầu lý do khẩn cấp khi requestMode là Emergency', async () => {
    const fixture = await deployDisbursementFixture();
    const createRequest = (requestMode) =>
      fixture.executor
        .connect(fixture.requestCreator)
        .createDisbursementRequest(
          1n,
          fixture.beneficiary.address,
          1n,
          'ipfs://evidence',
          requestMode,
          ''
        );

    await expect(createRequest(1)).to.be.revertedWithCustomError(
      fixture.executor,
      'EmergencyReasonRequired'
    );
    await expect(createRequest(0)).to.emit(fixture.executor, 'RequestCreated');
  });

  it('không lặp block timestamp trong ABI của các event giải ngân', async () => {
    const fixture = await deployDisbursementFixture();
    const eventInputNames = (eventName) =>
      fixture.executor.interface
        .getEvent(eventName)
        .inputs.map((input) => input.name);

    expect(eventInputNames('RequestCreated')).not.to.include('createdAt');
    expect(eventInputNames('RequestCreated')).not.to.include(
      'timeoutDeadline'
    );
    expect(eventInputNames('DisbursementExecuted')).not.to.include('burnedAt');
    expect(eventInputNames('EmergencyAdvanceExecuted')).not.to.include(
      'timestamp'
    );
    expect(eventInputNames('EvidenceLockOpened')).not.to.include('deadline');
  });

  it('giữ nguyên subjectId ABI khi hash trực tiếp các trường tĩnh', async () => {
    const fixture = await deployDisbursementFixture();
    const abiCoder = fixture.ethers.AbiCoder.defaultAbiCoder();
    const hashSubject = (types, values) =>
      fixture.ethers.keccak256(abiCoder.encode(types, values));

    expect(await fixture.executor.disbursementSubjectId(7n)).to.equal(
      hashSubject(
        ['bytes32', 'uint256'],
        [fixture.ethers.id('DCP_DISBURSEMENT_REQUEST'), 7n]
      )
    );
    expect(
      await fixture.executor.projectArbitrationSubjectId(7n, true, 3n)
    ).to.equal(
      hashSubject(
        ['bytes32', 'uint256', 'uint64'],
        [fixture.ethers.id('DCP_PROJECT_FREEZE'), 7n, 3n]
      )
    );
    expect(
      await fixture.executor.projectArbitrationSubjectId(7n, false, 4n)
    ).to.equal(
      hashSubject(
        ['bytes32', 'uint256', 'uint64'],
        [fixture.ethers.id('DCP_PROJECT_UNFREEZE'), 7n, 4n]
      )
    );
    expect(await fixture.executor.evidenceClearSubjectId(7n, 2n)).to.equal(
      hashSubject(
        ['bytes32', 'uint256', 'uint256'],
        [fixture.ethers.id('DCP_EMERGENCY_EVIDENCE_CLEAR'), 7n, 2n]
      )
    );
  });

  it('giữ trần 25% đợt đầu rồi cho các đợt sau dùng hết trần vòng đời 97%', async () => {
    const fixture = await deployDisbursementFixture({
      raisedAmount: 5_000_000n
    });

    await expect(
      fixture.executor
        .connect(fixture.requestCreator)
        .createDisbursementRequest(
          1n,
          fixture.beneficiary.address,
          1_250_001n,
          'ipfs://too-much',
          0,
          ''
        )
    )
      .to.be.revertedWithCustomError(
        fixture.executor,
        'MaxWithdrawalExceeded'
      )
      .withArgs(1_250_001n, 1_250_000n);

    const firstRequestId = await createNormalRequest(fixture, 1_250_000n);
    const firstSignatures = await signRequestDecision(
      fixture,
      firstRequestId,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      true
    );
    await fixture.executor.approveViaCommittee(
      firstRequestId,
      DEFAULT_REASON,
      firstSignatures
    );
    await fixture.executor
      .connect(fixture.finalizer)
      .finalizeDisbursement(firstRequestId, 101n);
    expect(await fixture.executor.hasCompletedNormalDisbursement(1n)).to.equal(
      true
    );

    const secondRequestId = await createNormalRequest(fixture, 3_600_000n);
    expect(secondRequestId).to.equal(2n);
    expect(await fixture.executor.availableBudget(1n)).to.equal(0n);
  });

  it('nhập bất biến lịch sử cutover để không mở lại trần 97% và transactionId cũ', async () => {
    const fixture = await deployDisbursementFixture();
    const executorFactory = await fixture.ethers.getContractFactory(
      'DisbursementExecutor'
    );
    const historicalTransactionId = 9_001n;
    const migratedExecutor = await executorFactory.deploy(
      await fixture.token.getAddress(),
      await fixture.ranking.getAddress(),
      await fixture.governance.getAddress(),
      fixture.admin.address,
      fixture.requestCreator.address,
      fixture.finalizer.address,
      [
        {
          legacyRequestId: 7n,
          projectId: 1n,
          amount: 40_000_000n,
          transactionId: historicalTransactionId
        }
      ]
    );
    await migratedExecutor.waitForDeployment();

    expect(await migratedExecutor.spentTotal(1n)).to.equal(40_000_000n);
    expect(
      await migratedExecutor.hasCompletedNormalDisbursement(1n)
    ).to.equal(true);
    expect(
      await migratedExecutor.finalizedRequestByTransactionId(
        historicalTransactionId
      )
    ).to.equal(7n);
    expect(await migratedExecutor.availableBudget(1n)).to.equal(57_000_000n);

    const requestId = await migratedExecutor
      .connect(fixture.requestCreator)
      .createDisbursementRequest.staticCall(
        1n,
        fixture.beneficiary.address,
        30_000_000n,
        'ipfs://post-migration',
        0,
        ''
      );
    await migratedExecutor
      .connect(fixture.requestCreator)
      .createDisbursementRequest(
        1n,
        fixture.beneficiary.address,
        30_000_000n,
        'ipfs://post-migration',
        0,
        ''
      );
    const migratedFixture = { ...fixture, executor: migratedExecutor };
    const signatures = await signRequestDecision(
      migratedFixture,
      requestId,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      true
    );
    await migratedExecutor.approveViaCommittee(
      requestId,
      DEFAULT_REASON,
      signatures
    );
    await expect(
      migratedExecutor
        .connect(fixture.finalizer)
        .finalizeDisbursement(requestId, historicalTransactionId)
    )
      .to.be.revertedWithCustomError(
        migratedExecutor,
        'TransactionAlreadyFinalized'
      )
      .withArgs(historicalTransactionId, 7n);
  });

  it('từ chối manifest cutover trùng request hoặc trùng transactionId', async () => {
    const fixture = await deployDisbursementFixture();
    const executorFactory = await fixture.ethers.getContractFactory(
      'DisbursementExecutor'
    );
    const deployWithHistory = (historicalDisbursements) =>
      executorFactory.deploy(
        fixture.token.getAddress(),
        fixture.ranking.getAddress(),
        fixture.governance.getAddress(),
        fixture.admin.address,
        fixture.requestCreator.address,
        fixture.finalizer.address,
        historicalDisbursements
      );

    await expect(
      deployWithHistory([
        [2n, 1n, 1n, 101n],
        [2n, 1n, 1n, 102n]
      ])
    ).to.be.revertedWithCustomError(
      executorFactory,
      'InvalidHistoricalDisbursement'
    );
    await expect(
      deployWithHistory([
        [1n, 1n, 1n, 101n],
        [2n, 1n, 1n, 101n]
      ])
    )
      .to.be.revertedWithCustomError(
        executorFactory,
        'TransactionAlreadyFinalized'
      )
      .withArgs(101n, 1n);

    const oversizedManifest = Array.from({ length: 101 }, (_, index) => [
      BigInt(index + 1),
      1n,
      1n,
      BigInt(index + 1_000)
    ]);
    await expect(
      deployWithHistory(oversizedManifest)
    )
      .to.be.revertedWithCustomError(
        executorFactory,
        'HistoricalDisbursementLimitExceeded'
      )
      .withArgs(101n, 100n);
  });

  it('giữ manifest cutover cực đại dưới giới hạn initcode và gas deploy', async () => {
    const fixture = await deployDisbursementFixture();
    for (let projectId = 2n; projectId <= 100n; projectId += 1n) {
      await fixture.ranking.connect(fixture.admin).createProject(projectId);
    }
    const historicalDisbursements = Array.from(
      { length: 100 },
      (_, index) => [
        BigInt(index + 1),
        BigInt(index + 1),
        1n,
        BigInt(index + 1_000)
      ]
    );
    const executorFactory = await fixture.ethers.getContractFactory(
      'DisbursementExecutor'
    );
    const deploymentTransaction = await executorFactory.getDeployTransaction(
      await fixture.token.getAddress(),
      await fixture.ranking.getAddress(),
      await fixture.governance.getAddress(),
      fixture.admin.address,
      fixture.requestCreator.address,
      fixture.finalizer.address,
      historicalDisbursements
    );
    const initcodeBytes = (deploymentTransaction.data.length - 2) / 2;
    const deploymentGas = await fixture.admin.estimateGas(
      deploymentTransaction
    );

    expect(initcodeBytes).to.be.lessThanOrEqual(49_152);
    expect(deploymentGas).to.be.lessThan(20_000_000n);
  });

  it('không duyệt khi thiếu Chủ tịch nhưng relayer lạ duyệt được với đúng 3/5', async () => {
    const fixture = await deployDisbursementFixture();
    const requestId = await createNormalRequest(fixture);
    const missingChair = await signRequestDecision(
      fixture,
      requestId,
      fixture.members,
      true
    );
    await expect(
      fixture.executor
        .connect(fixture.outsider)
        .approveViaCommittee(requestId, DEFAULT_REASON, missingChair)
    ).to.be.revertedWithCustomError(
      fixture.executor,
      'ChairSignatureMissing'
    );

    const validSignatures = await signRequestDecision(
      fixture,
      requestId,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      true,
      100n
    );
    await expect(
      fixture.executor
        .connect(fixture.outsider)
        .approveViaCommittee(requestId, DEFAULT_REASON, validSignatures)
    ).to.emit(fixture.executor, 'RequestStatusChanged');
    expect((await fixture.executor.getRequest(requestId)).status).to.equal(2n);
  });

  it('không thể đốt trước chữ ký Executor bằng cách gọi trực tiếp Governance', async () => {
    const fixture = await deployDisbursementFixture();
    const requestId = await createNormalRequest(fixture);
    const signatures = await signRequestDecision(
      fixture,
      requestId,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      true,
      40n
    );
    const subjectId = await fixture.executor.disbursementSubjectId(requestId);

    await expect(
      fixture.governance.connect(fixture.outsider).recordDecision(
        DECISION_KIND.Disbursement,
        subjectId,
        true,
        DEFAULT_REASON,
        signatures
      )
    ).to.be.revertedWithCustomError(fixture.governance, 'InvalidSignature');
    expect(
      await fixture.governance.nonceBitmap(fixture.chair.address, 0n)
    ).to.equal(0n);

    await fixture.executor
      .connect(fixture.outsider)
      .approveViaCommittee(requestId, DEFAULT_REASON, signatures);
    expect(
      await fixture.executor.committeeNonceBitmap(
        fixture.chair.address,
        0n
      )
    ).to.equal(1n << 40n);
    expect((await fixture.executor.getRequest(requestId)).status).to.equal(2n);
  });

  it('từ chối chữ ký Executor được tạo cho chain hoặc contract khác', async () => {
    const fixture = await deployDisbursementFixture();
    const requestId = await createNormalRequest(fixture);
    const subjectId = await fixture.executor.disbursementSubjectId(requestId);
    const network = await fixture.ethers.provider.getNetwork();
    const signers = [fixture.chair, fixture.members[0], fixture.members[1]];
    const input = {
      kind: DECISION_KIND.Disbursement,
      subjectId,
      approved: true,
      reasonHash: DEFAULT_REASON,
      nonceBase: 60n
    };
    const wrongChainSignatures = await signCommitteeDecision(
      fixture,
      signers,
      {
        ...input,
        domainOverride: { chainId: network.chainId + 1n }
      }
    );

    await expect(
      fixture.executor.approveViaCommittee(
        requestId,
        DEFAULT_REASON,
        wrongChainSignatures
      )
    ).to.be.revertedWithCustomError(fixture.executor, 'InvalidSignature');

    const wrongContractSignatures = await signCommitteeDecision(
      fixture,
      signers,
      {
        ...input,
        domainOverride: { verifyingContract: await fixture.vault.getAddress() }
      }
    );
    await expect(
      fixture.executor.approveViaCommittee(
        requestId,
        DEFAULT_REASON,
        wrongContractSignatures
      )
    ).to.be.revertedWithCustomError(fixture.executor, 'InvalidSignature');
    expect(
      await fixture.executor.committeeNonceBitmap(fixture.chair.address, 0n)
    ).to.equal(0n);
  });

  it('chỉ finalizer hoàn tất được và rollback toàn bộ sổ nếu token burn thất bại', async () => {
    const fixture = await deployDisbursementFixture();
    const requestId = await createNormalRequest(fixture);
    const signatures = await signRequestDecision(
      fixture,
      requestId,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      true
    );
    await fixture.executor
      .connect(fixture.outsider)
      .approveViaCommittee(requestId, DEFAULT_REASON, signatures);

    await expect(
      fixture.executor
        .connect(fixture.outsider)
        .finalizeDisbursement(requestId, 1n)
    )
      .to.be.revertedWithCustomError(
        fixture.executor,
        'AccessControlUnauthorizedAccount'
      )
      .withArgs(
        fixture.outsider.address,
        fixture.ethers.id('FINALIZER_ROLE')
      );

    await fixture.token.connect(fixture.admin).pauseContract();
    await expect(
      fixture.executor
        .connect(fixture.finalizer)
        .finalizeDisbursement(requestId, 1n)
    ).to.be.revertedWithCustomError(fixture.token, 'EnforcedPause');
    expect(await fixture.executor.spentTotal(1n)).to.equal(0n);
    expect((await fixture.executor.getRequest(requestId)).status).to.equal(2n);

    await fixture.token.connect(fixture.admin).unpauseContract();
    await expect(
      fixture.executor
        .connect(fixture.finalizer)
        .finalizeDisbursement(requestId, 1n)
    ).to.emit(fixture.executor, 'DisbursementExecuted');
    expect(await fixture.executor.spentTotal(1n)).to.equal(10_000_000n);
    expect(await fixture.token.balanceOf(await fixture.ranking.getAddress()))
      .to.equal(90_000_000n);
  });

  it('chỉ finalizer hủy hồ sơ Approved bằng quyết định 3/5 và giải phóng reservation khi pause', async () => {
    const fixture = await deployDisbursementFixture();
    const requestId = await createNormalRequest(fixture);
    const approvalSignatures = await signRequestDecision(
      fixture,
      requestId,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      true
    );
    await fixture.executor.approveViaCommittee(
      requestId,
      DEFAULT_REASON,
      approvalSignatures
    );

    const cancellationReason = fixture.ethers.id('PAYOS-PERMANENT-FAILURE');
    const cancellationSignatures = await signCancellationDecision(
      fixture,
      requestId,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      cancellationReason,
      100n
    );
    await fixture.executor.connect(fixture.admin).pauseContract();

    await expect(
      fixture.executor
        .connect(fixture.outsider)
        .cancelApprovedDisbursement(
          requestId,
          cancellationReason,
          cancellationSignatures
        )
    )
      .to.be.revertedWithCustomError(
        fixture.executor,
        'AccessControlUnauthorizedAccount'
      )
      .withArgs(
        fixture.outsider.address,
        fixture.ethers.id('FINALIZER_ROLE')
      );
    await expect(
      fixture.executor
        .connect(fixture.finalizer)
        .cancelApprovedDisbursement(
          requestId,
          cancellationReason,
          cancellationSignatures
        )
    )
      .to.emit(fixture.executor, 'RequestStatusChanged')
      .withArgs(requestId, 2n, 6n, cancellationReason);

    expect((await fixture.executor.getRequest(requestId)).status).to.equal(6n);
    expect(await fixture.executor.spentTotal(1n)).to.equal(0n);
    expect(await fixture.executor.availableBudget(1n)).to.equal(97_000_000n);
    await expect(
      fixture.executor
        .connect(fixture.finalizer)
        .finalizeDisbursement(requestId, 1n)
    ).to.be.revertedWithCustomError(fixture.executor, 'EnforcedPause');

    await fixture.executor.connect(fixture.admin).unpauseContract();
    await expect(
      fixture.executor
        .connect(fixture.finalizer)
        .finalizeDisbursement(requestId, 1n)
    ).to.be.revertedWithCustomError(fixture.executor, 'InvalidRequestState');
    expect(await createNormalRequest(fixture)).to.equal(2n);
  });

  it('không dùng được chữ ký từ chối Pending để hủy hồ sơ đã Approved', async () => {
    const fixture = await deployDisbursementFixture();
    const requestId = await createNormalRequest(fixture);
    const staleRejectSignatures = await signRequestDecision(
      fixture,
      requestId,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      false,
      1_000n
    );
    const approvalSignatures = await signRequestDecision(
      fixture,
      requestId,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      true,
      2_000n
    );
    await fixture.executor.approveViaCommittee(
      requestId,
      DEFAULT_REASON,
      approvalSignatures
    );

    await expect(
      fixture.executor
        .connect(fixture.finalizer)
        .cancelApprovedDisbursement(
          requestId,
          DEFAULT_REASON,
          staleRejectSignatures
        )
    ).to.be.revertedWithCustomError(fixture.executor, 'InvalidSignature');
    expect((await fixture.executor.getRequest(requestId)).status).to.equal(2n);

    await expect(
      fixture.executor
        .connect(fixture.finalizer)
        .cancelApprovedDisbursement(
          requestId,
          fixture.ethers.ZeroHash,
          []
        )
    ).to.be.revertedWithCustomError(
      fixture.executor,
      'InvalidCancellationReason'
    );
  });

  it('không cho chữ ký hủy giải phóng reservation sau khi PayOS đã được finalize', async () => {
    const fixture = await deployDisbursementFixture();
    const requestId = await createNormalRequest(fixture);
    const approvalSignatures = await signRequestDecision(
      fixture,
      requestId,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      true,
      3_000n
    );
    await fixture.executor.approveViaCommittee(
      requestId,
      DEFAULT_REASON,
      approvalSignatures
    );
    const cancellationReason = fixture.ethers.id('STALE-PAYOS-FAILURE');
    const cancellationSignatures = await signCancellationDecision(
      fixture,
      requestId,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      cancellationReason,
      4_000n
    );

    await fixture.executor
      .connect(fixture.finalizer)
      .finalizeDisbursement(requestId, 4_100n);
    await expect(
      fixture.executor
        .connect(fixture.finalizer)
        .cancelApprovedDisbursement(
          requestId,
          cancellationReason,
          cancellationSignatures
        )
    ).to.be.revertedWithCustomError(fixture.executor, 'InvalidRequestState');
    expect(await fixture.executor.spentTotal(1n)).to.equal(10_000_000n);
    expect((await fixture.executor.getRequest(requestId)).status).to.equal(4n);
  });

  it('không cho một PayOS transaction ID hoàn tất và burn cho hai request', async () => {
    const fixture = await deployDisbursementFixture();
    const firstRequestId = await createNormalRequest(fixture);
    const firstSignatures = await signRequestDecision(
      fixture,
      firstRequestId,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      true
    );
    await fixture.executor.approveViaCommittee(
      firstRequestId,
      DEFAULT_REASON,
      firstSignatures
    );
    await fixture.executor
      .connect(fixture.finalizer)
      .finalizeDisbursement(firstRequestId, 777n);

    const secondRequestId = await createNormalRequest(fixture);
    const secondSignatures = await signRequestDecision(
      fixture,
      secondRequestId,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      true,
      100n
    );
    await fixture.executor.approveViaCommittee(
      secondRequestId,
      DEFAULT_REASON,
      secondSignatures
    );

    await expect(
      fixture.executor
        .connect(fixture.finalizer)
        .finalizeDisbursement(secondRequestId, 777n)
    )
      .to.be.revertedWithCustomError(
        fixture.executor,
        'TransactionAlreadyFinalized'
      )
      .withArgs(777n, firstRequestId);
    expect(await fixture.executor.spentTotal(1n)).to.equal(10_000_000n);
    expect((await fixture.executor.getRequest(secondRequestId)).status).to.equal(
      2n
    );

    await fixture.executor
      .connect(fixture.finalizer)
      .finalizeDisbursement(secondRequestId, 778n);
    expect(await fixture.executor.spentTotal(1n)).to.equal(20_000_000n);
    expect(await fixture.executor.finalizedRequestByTransactionId(778n)).to.equal(
      secondRequestId
    );
  });

  it('hết hạn permissionless giải phóng giữ chỗ nhưng không có đường admin huỷ hoặc gia hạn', async () => {
    const fixture = await deployDisbursementFixture();
    const requestId = await createNormalRequest(fixture, 20_000_000n);
    await expect(
      fixture.executor.connect(fixture.outsider).expireRequest(requestId)
    ).to.be.revertedWithCustomError(fixture.executor, 'RequestNotExpired');

    await fixture.ethers.provider.send('evm_increaseTime', [7 * 24 * 60 * 60 + 1]);
    await fixture.ethers.provider.send('evm_mine', []);
    await fixture.executor.connect(fixture.outsider).expireRequest(requestId);
    expect((await fixture.executor.getRequest(requestId)).status).to.equal(7n);
    expect(await fixture.executor.availableBudget(1n)).to.equal(97_000_000n);
    expect(
      fixture.executor.interface.getFunction('cancelRequestByAdmin')
    ).to.equal(null);
    expect(
      fixture.executor.interface.getFunction('extendRequestTimeout')
    ).to.equal(null);
  });

  it('đóng/gỡ băng bắt buộc 5/5 và giữ nguyên hồ sơ Pending qua chu kỳ', async () => {
    const fixture = await deployDisbursementFixture();
    const requestId = await createNormalRequest(fixture);
    const freezeSubject = await fixture.executor.projectArbitrationSubjectId(
      1n,
      true,
      1n
    );
    const fourSignatures = await signCommitteeDecision(
      fixture,
      [fixture.chair, ...fixture.members.slice(0, 3)],
      {
        kind: DECISION_KIND.Arbitration,
        subjectId: freezeSubject,
        approved: true,
        reasonHash: DEFAULT_REASON,
        nonceBase: 1_000n
      }
    );
    await expect(
      fixture.executor
        .connect(fixture.outsider)
        .freezeProject(1n, DEFAULT_REASON, fourSignatures)
    ).to.be.revertedWithCustomError(
      fixture.executor,
      'ArbitrationRequiresUnanimity'
    );

    const fiveSignatures = await signCommitteeDecision(
      fixture,
      [fixture.chair, ...fixture.members],
      {
        kind: DECISION_KIND.Arbitration,
        subjectId: freezeSubject,
        approved: true,
        reasonHash: DEFAULT_REASON,
        nonceBase: 2_000n
      }
    );
    const duplicateSeatSignatures = [
      fiveSignatures[0],
      fiveSignatures[1],
      fiveSignatures[2],
      fiveSignatures[3],
      fiveSignatures[0]
    ];
    await expect(
      fixture.executor
        .connect(fixture.outsider)
        .freezeProject(1n, DEFAULT_REASON, duplicateSeatSignatures)
    ).to.be.revertedWithCustomError(
      fixture.executor,
      'ArbitrationRequiresUnanimity'
    );
    await fixture.executor
      .connect(fixture.outsider)
      .freezeProject(1n, DEFAULT_REASON, fiveSignatures);
    expect(await fixture.executor.isProjectFrozen(1n)).to.equal(true);
    expect((await fixture.executor.getRequest(requestId)).status).to.equal(1n);

    const approveSignatures = await signRequestDecision(
      fixture,
      requestId,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      true,
      3_000n
    );
    await expect(
      fixture.executor
        .connect(fixture.outsider)
        .approveViaCommittee(requestId, DEFAULT_REASON, approveSignatures)
    ).to.be.revertedWithCustomError(fixture.executor, 'ProjectIsFrozen');

    const unfreezeSubject = await fixture.executor.projectArbitrationSubjectId(
      1n,
      false,
      2n
    );
    const unfreezeSignatures = await signCommitteeDecision(
      fixture,
      [fixture.chair, ...fixture.members],
      {
        kind: DECISION_KIND.Arbitration,
        subjectId: unfreezeSubject,
        approved: true,
        reasonHash: DEFAULT_REASON,
        nonceBase: 4_000n
      }
    );
    await fixture.executor
      .connect(fixture.outsider)
      .unfreezeProject(1n, DEFAULT_REASON, unfreezeSignatures);
    expect(await fixture.executor.isProjectFrozen(1n)).to.equal(false);

    await fixture.executor
      .connect(fixture.outsider)
      .approveViaCommittee(requestId, DEFAULT_REASON, approveSignatures);
    expect((await fixture.executor.getRequest(requestId)).status).to.equal(2n);
  });

  it('cho finalizer đối soát hồ sơ đã Approved dù dự án bị đóng băng sau đó', async () => {
    const fixture = await deployDisbursementFixture();
    const requestId = await createNormalRequest(fixture);
    const approveSignatures = await signRequestDecision(
      fixture,
      requestId,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      true,
      8_000n
    );
    await fixture.executor.approveViaCommittee(
      requestId,
      DEFAULT_REASON,
      approveSignatures
    );

    const freezeSubject = await fixture.executor.projectArbitrationSubjectId(
      1n,
      true,
      1n
    );
    const freezeSignatures = await signCommitteeDecision(
      fixture,
      [fixture.chair, ...fixture.members],
      {
        kind: DECISION_KIND.Arbitration,
        subjectId: freezeSubject,
        approved: true,
        reasonHash: DEFAULT_REASON,
        nonceBase: 8_100n
      }
    );
    await fixture.executor.freezeProject(
      1n,
      DEFAULT_REASON,
      freezeSignatures
    );

    await fixture.executor
      .connect(fixture.finalizer)
      .finalizeDisbursement(requestId, 8_200n);
    expect((await fixture.executor.getRequest(requestId)).status).to.equal(4n);
    expect(await fixture.executor.spentTotal(1n)).to.equal(10_000_000n);
    expect(await fixture.executor.projectFrozen(1n)).to.equal(true);
  });

  it('từ chối bằng 3/5 giải phóng ngân sách kể cả dự án đang đóng băng', async () => {
    const fixture = await deployDisbursementFixture();
    const requestId = await createNormalRequest(fixture, 25_000_000n);
    const freezeSubject = await fixture.executor.projectArbitrationSubjectId(
      1n,
      true,
      1n
    );
    const freezeSignatures = await signCommitteeDecision(
      fixture,
      [fixture.chair, ...fixture.members],
      {
        kind: DECISION_KIND.Arbitration,
        subjectId: freezeSubject,
        approved: true,
        reasonHash: DEFAULT_REASON,
        nonceBase: 5_000n
      }
    );
    await fixture.executor.freezeProject(
      1n,
      DEFAULT_REASON,
      freezeSignatures
    );

    const rejectSignatures = await signRequestDecision(
      fixture,
      requestId,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      false,
      6_000n
    );
    await fixture.executor
      .connect(fixture.outsider)
      .rejectViaCommittee(requestId, DEFAULT_REASON, rejectSignatures);
    expect((await fixture.executor.getRequest(requestId)).status).to.equal(5n);
    expect(await fixture.executor.availableBudget(1n)).to.equal(97_000_000n);
  });

  it('từ chối với reasonHash rỗng mà không làm đổi dữ liệu quan sát được', async () => {
    const fixture = await deployDisbursementFixture();
    const requestId = await createNormalRequest(fixture);
    const rejectSignatures = await signCommitteeDecision(
      fixture,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      {
        kind: DECISION_KIND.Disbursement,
        subjectId: await fixture.executor.disbursementSubjectId(requestId),
        approved: false,
        reasonHash: fixture.ethers.ZeroHash,
        nonceBase: 7_000n
      }
    );

    await expect(
      fixture.executor.rejectViaCommittee(
        requestId,
        fixture.ethers.ZeroHash,
        rejectSignatures
      )
    )
      .to.emit(fixture.executor, 'RequestStatusChanged')
      .withArgs(requestId, 1n, 5n, fixture.ethers.ZeroHash);

    const request = await fixture.executor.getRequest(requestId);
    expect(request.status).to.equal(5n);
    expect(request.rejectReasonHash).to.equal(fixture.ethers.ZeroHash);
  });

  it('wiring Vault chỉ thực hiện một lần và từ chối contract trỏ sang Executor khác', async () => {
    const fixture = await deployDisbursementFixture();
    await expect(
      fixture.executor
        .connect(fixture.admin)
        .setEmergencyVault(await fixture.vault.getAddress())
    ).to.be.revertedWithCustomError(fixture.executor, 'AlreadyWired');
    await expect(
      fixture.executor
        .connect(fixture.outsider)
        .reserveEmergencyAdvance(1n, 1n, 1n, fixture.ethers.id('VENDOR'))
    ).to.be.revertedWithCustomError(fixture.executor, 'OnlyEmergencyVault');
  });
});

describe('DisbursementExecutor — gas regression', () => {
  it('giữ các đường giải ngân và trọng tài chính dưới trần gas đã đo', async () => {
    const fixture = await deployDisbursementFixture();
    const createTransaction = await fixture.executor
      .connect(fixture.requestCreator)
      .createDisbursementRequest(
        1n,
        fixture.beneficiary.address,
        10_000_000n,
        'ipfs://gas-regression',
        0,
        ''
      );
    const createGasUsed = (await createTransaction.wait()).gasUsed;
    expect(createGasUsed).to.be.lessThan(MAX_CREATE_NORMAL_REQUEST_GAS);

    const approvalSignatures = await signRequestDecision(
      fixture,
      1n,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      true
    );
    const approveTransaction = await fixture.executor.approveViaCommittee(
      1n,
      DEFAULT_REASON,
      approvalSignatures
    );
    const approveGasUsed = (await approveTransaction.wait()).gasUsed;
    expect(approveGasUsed).to.be.lessThan(MAX_APPROVE_NORMAL_REQUEST_GAS);

    const finalizeTransaction = await fixture.executor
      .connect(fixture.finalizer)
      .finalizeDisbursement(1n, 90_001n);
    const finalizeGasUsed = (await finalizeTransaction.wait()).gasUsed;
    expect(finalizeGasUsed).to.be.lessThan(MAX_FINALIZE_NORMAL_REQUEST_GAS);

    const freezeSubject = await fixture.executor.projectArbitrationSubjectId(
      1n,
      true,
      1n
    );
    const freezeSignatures = await signCommitteeDecision(
      fixture,
      [fixture.chair, ...fixture.members],
      {
        kind: DECISION_KIND.Arbitration,
        subjectId: freezeSubject,
        approved: true,
        reasonHash: DEFAULT_REASON,
        nonceBase: 40_000n
      }
    );
    const freezeTransaction = await fixture.executor.freezeProject(
      1n,
      DEFAULT_REASON,
      freezeSignatures
    );
    const freezeGasUsed = (await freezeTransaction.wait()).gasUsed;
    expect(freezeGasUsed).to.be.lessThan(MAX_FREEZE_PROJECT_GAS);
  });
});
