import { expect } from 'chai';
import { deployDisbursementFixture, signCommitteeDecision, DECISION_KIND, DEFAULT_REASON, pauseGovernance, createAndDrawEmergency, buildEmergencySignatures } from './disbursement-test-helpers.js';

/** Nối ba contract thật để kiểm cả ngưỡng chữ ký và đường gọi trực tiếp có quyền cũ. */
async function fixtureWithStaking() {
  const fixture = await deployDisbursementFixture();
  const { ethers, admin, executor, token, ranking, donor } = fixture;
  const staking = await (await ethers.getContractFactory('AuditorStaking')).deploy(await token.getAddress(), admin.address, 100n, admin.address);
  await staking.waitForDeployment();
  await ranking.connect(admin).setDisbursementExecutor(await executor.getAddress());
  await staking.connect(admin).setDisbursementExecutor(await executor.getAddress());
  await executor.connect(admin).setAuditorStaking(await staking.getAddress());
  await token.connect(admin).mintFromBackend(donor.address, 1_000_000n, 'ARBITRATION-STAKE');
  await token.connect(donor).approve(await staking.getAddress(), 1000n);
  await staking.connect(donor).stake(1000n);
  return { ...fixture, staking };
}

/** Ký phán quyết với roster thật; cho phép thay quorum/domain để kiểm các trường hợp tấn công. */
async function signatures(fixture, subjectId, options = {}) {
  return signCommitteeDecision(fixture, options.signers || [fixture.chair, ...fixture.members], {
    kind: DECISION_KIND.Arbitration, subjectId, approved: true, reasonHash: DEFAULT_REASON, ...options
  });
}

describe('Executor arbitration enforcement', function () {
  it('đủ 5/5 mới đóng dự án và giải phóng request Pending trong cùng giao dịch', async function () {
    const fixture = await fixtureWithStaking();
    const { executor, ranking, requestCreator, beneficiary } = fixture;
    await executor.connect(requestCreator).createDisbursementRequest(1n, beneficiary.address, 100n, 'ipfs://evidence', 0, '');
    const signed = await signatures(fixture, await executor.projectClosureSubjectId(1n));
    await expect(executor.closeProject(1n, DEFAULT_REASON, signed.slice(0, 4))).to.be.revertedWithCustomError(executor, 'ArbitrationRequiresUnanimity');
    await expect(executor.closeProject(1n, DEFAULT_REASON, signed)).to.emit(executor, 'ProjectClosedByCommittee').withArgs(1n, DEFAULT_REASON);
    expect((await ranking.getProjectSnapshot(1n)).projectStatus).to.equal(3n);
    expect((await executor.getRequest(1n)).status).to.equal(5n);
    await expect(executor.closeProject(1n, DEFAULT_REASON, signed)).to.be.revertedWithCustomError(executor, 'ProjectIsClosed');
    await expect(executor.connect(requestCreator).createDisbursementRequest(1n, beneficiary.address, 100n, 'ipfs://new', 0, '')).to.be.revertedWithCustomError(executor, 'ProjectIsFrozen');
    const reopen = await signatures(fixture, await executor.projectArbitrationSubjectId(1n, false, 1n), { nonceBase: 100n });
    await expect(executor.unfreezeProject(1n, DEFAULT_REASON, reopen)).to.be.revertedWithCustomError(executor, 'ProjectIsClosed');
  });

  it('admin có PROJECT_MANAGER_ROLE hoặc SLASHER_ROLE vẫn không thể gọi đường cũ', async function () {
    const { ranking, staking, admin, donor } = await fixtureWithStaking();
    await expect(ranking.connect(admin).setProjectStatus(1n, 3)).to.be.revertedWithCustomError(ranking, 'OnlyDisbursementExecutor');
    await expect(staking.connect(admin).slash(donor.address, 100n, 'bypass')).to.be.revertedWithCustomError(staking, 'OnlyDisbursementExecutor');
    expect(await staking.stakedBalance(donor.address)).to.equal(1000n);
  });

  it('chặn phạt thiếu ghế/trùng ví, cho phép 5/5 và chống tái dùng mã vụ việc', async function () {
    const fixture = await fixtureWithStaking();
    const { executor, staking, donor } = fixture;
    const subject = await executor.auditorSlashSubjectId(donor.address, 100n, 'CASE-1');
    const signed = await signatures(fixture, subject);
    await expect(executor.slashAuditor(donor.address, 100n, 'CASE-1', DEFAULT_REASON, signed.slice(1))).to.be.revertedWithCustomError(executor, 'ArbitrationRequiresUnanimity');
    await expect(executor.slashAuditor(donor.address, 100n, 'CASE-1', DEFAULT_REASON, [...signed.slice(0, 4), signed[0]])).to.be.revertedWithCustomError(executor, 'ArbitrationRequiresUnanimity');
    await expect(executor.slashAuditor(donor.address, 100n, 'CASE-1', DEFAULT_REASON, signed)).to.emit(staking, 'Slashed').withArgs(donor.address, 100n, 'CASE-1');
    expect(await staking.stakedBalance(donor.address)).to.equal(900n);
    expect(await staking.rewardPool()).to.equal(100n);
    const retry = await signatures(fixture, subject, { nonceBase: 100n });
    await expect(executor.slashAuditor(donor.address, 100n, 'CASE-1', DEFAULT_REASON, retry)).to.be.revertedWithCustomError(staking, 'AlreadyProcessedReasonCode');
  });

  it('khóa số tiền, người bị phạt, mã vụ việc và domain vào chữ ký', async function () {
    const fixture = await fixtureWithStaking();
    const { executor, donor, outsider, governance } = fixture;
    const subject = await executor.auditorSlashSubjectId(donor.address, 100n, 'CASE-1');
    const signed = await signatures(fixture, subject);
    for (const [staker, amount, code] of [[donor.address, 101n, 'CASE-1'], [outsider.address, 100n, 'CASE-1'], [donor.address, 100n, 'CASE-2']]) {
      await expect(executor.slashAuditor(staker, amount, code, DEFAULT_REASON, signed)).to.be.revertedWithCustomError(executor, 'InvalidSignature');
    }
    const wrongDomain = await signatures(fixture, subject, { domainOverride: { verifyingContract: await governance.getAddress() } });
    await expect(executor.slashAuditor(donor.address, 100n, 'CASE-1', DEFAULT_REASON, wrongDomain)).to.be.revertedWithCustomError(executor, 'InvalidSignature');
  });

  it('không đóng khi request đã Approved; giữ reservation và chữ ký để xử lý sau đối soát', async function () {
    const fixture = await fixtureWithStaking();
    const { executor, requestCreator, beneficiary, chair, members } = fixture;
    await executor.connect(requestCreator).createDisbursementRequest(1n, beneficiary.address, 100n, 'ipfs://evidence', 0, '');
    const approval = await signCommitteeDecision(fixture, [chair, ...members.slice(0, 2)], { kind: 0, subjectId: await executor.disbursementSubjectId(1n), approved: true, reasonHash: DEFAULT_REASON, nonceBase: 100n });
    await executor.approveViaCommittee(1n, DEFAULT_REASON, approval);
    const closure = await signatures(fixture, await executor.projectClosureSubjectId(1n));
    await expect(executor.closeProject(1n, DEFAULT_REASON, closure)).to.be.revertedWithCustomError(executor, 'OutstandingApprovedPayment');
    expect((await executor.getRequest(1n)).status).to.equal(2n);
  });

  it('nối dây chỉ một lần và phán quyết bị chặn khi Governance pause', async function () {
    const fixture = await fixtureWithStaking();
    const { executor, ranking, staking, admin } = fixture;
    await expect(ranking.connect(admin).setDisbursementExecutor(await executor.getAddress())).to.be.revertedWithCustomError(ranking, 'ExecutorAlreadyBound');
    await expect(staking.connect(admin).setDisbursementExecutor(await executor.getAddress())).to.be.revertedWithCustomError(staking, 'ExecutorAlreadyBound');
    await expect(executor.connect(admin).setAuditorStaking(await staking.getAddress())).to.be.revertedWithCustomError(executor, 'AuditorStakingAlreadyBound');
    const signed = await signatures(fixture, await executor.projectClosureSubjectId(1n));
    await pauseGovernance(fixture);
    await expect(executor.closeProject(1n, DEFAULT_REASON, signed)).to.be.revertedWithCustomError(executor, 'GovernancePaused');
  });

  it('giữ nguyên khoản CERF đã duyệt khi phán quyết đóng dự án bị chặn', async function () {
    const fixture = await fixtureWithStaking();
    const { executor, vault, ranking } = fixture;
    const { requestId, request } = await createAndDrawEmergency(fixture, 100n);
    const approval = await buildEmergencySignatures(fixture, requestId, request);
    await vault.approveEmergency(requestId, approval.chairSignature, approval.memberSignature, approval.regulatorySignature);
    const closure = await signatures(fixture, await executor.projectClosureSubjectId(1n));
    await expect(executor.closeProject(1n, DEFAULT_REASON, closure)).to.be.revertedWithCustomError(executor, 'OutstandingApprovedPayment');
    expect(await executor.reservedEmergencyAmount(1n)).to.equal(100n);
    expect((await ranking.getProjectSnapshot(1n)).projectStatus).to.equal(1n);
    expect(await executor.projectFrozen(1n)).to.equal(false);
  });

  it('slash thất bại không tiêu chữ ký; nạp đủ cọc rồi retry cùng chữ ký thành công', async function () {
    const fixture = await fixtureWithStaking();
    const { executor, staking, donor, token } = fixture;
    const signed = await signatures(fixture, await executor.auditorSlashSubjectId(donor.address, 1001n, 'CASE-RETRY'));
    await expect(executor.slashAuditor(donor.address, 1001n, 'CASE-RETRY', DEFAULT_REASON, signed)).to.be.revertedWithCustomError(staking, 'InsufficientStakedBalance');
    await token.connect(donor).approve(await staking.getAddress(), 1n);
    await staking.connect(donor).stake(1n);
    await executor.slashAuditor(donor.address, 1001n, 'CASE-RETRY', DEFAULT_REASON, signed);
    expect(await staking.stakedBalance(donor.address)).to.equal(0n);
    expect(await staking.rewardPool()).to.equal(1001n);
  });

  it('ví chi thưởng không thể tiêu trước mã vụ việc để vô hiệu hóa phán quyết phạt 5/5', async function () {
    const fixture = await fixtureWithStaking();
    const { token, staking, executor, donor, admin } = fixture;
    await token.connect(admin).mintFromBackend(admin.address, 10000n, 'REWARD-FUND');
    await token.connect(admin).approve(await staking.getAddress(), 100n);
    await staking.connect(admin).fundRewardPool(100n);
    await staking.connect(admin).payReward(donor.address, 1n, 'CASE-1');
    const signed = await signatures(fixture, await executor.auditorSlashSubjectId(donor.address, 100n, 'CASE-1'));
    await expect(executor.slashAuditor(donor.address, 100n, 'CASE-1', DEFAULT_REASON, signed)).to.emit(staking, 'Slashed').withArgs(donor.address, 100n, 'CASE-1');
    expect(await staking.stakedBalance(donor.address)).to.equal(900n);
  });
});
