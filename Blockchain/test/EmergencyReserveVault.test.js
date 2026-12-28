import { expect } from 'chai';
import {
  DECISION_KIND,
  DEFAULT_REASON,
  buildEmergencySignatures,
  createAndDrawEmergency,
  deployDisbursementFixture,
  findSignerByAddress,
  pauseGovernance,
  signCommitteeDecision,
  signEmergencyCancellation,
  signEmergencyApproval,
  signEmergencyRecovery
} from './disbursement-test-helpers.js';

const MAX_FUND_VAULT_GAS = 55_000n;
const MAX_CREATE_EMERGENCY_REQUEST_GAS = 280_000n;
const MAX_DRAW_MEMBER_GAS = 80_000n;
const MAX_APPROVE_EMERGENCY_GAS = 300_000n;
const MAX_FINALIZE_EMERGENCY_GAS = 275_000n;
const MAX_EMERGENCY_EVIDENCE_CYCLE_GAS = 730_000n;

/** Hoàn tất khoản ứng đã được ba bên duyệt sau khi PayOS được đối soát thành công. */
async function finalizeApprovedEmergency(
  fixture,
  requestId,
  transactionId = 1n
) {
  return fixture.vault
    .connect(fixture.finalizer)
    .finalizeEmergencyRequest(requestId, transactionId);
}

/** Tính commitment reservation đúng chuẩn ABI mà Executor khóa giữa hai pha PayOS. */
function buildEmergencyReservationCommitment(
  fixture,
  requestId,
  projectId,
  amount,
  vendorRef
) {
  const reservationTypeHash = fixture.ethers.id(
    'EmergencyReservation(uint256 requestId,uint256 projectId,uint256 amount,bytes32 vendorRef)'
  );
  return fixture.ethers.keccak256(
    fixture.ethers.AbiCoder.defaultAbiCoder().encode(
      ['bytes32', 'uint256', 'uint256', 'uint256', 'bytes32'],
      [reservationTypeHash, requestId, projectId, amount, vendorRef]
    )
  );
}

describe('EmergencyReserveVault — bốc thăm và ba chữ ký', () => {
  it('công khai đúng hằng số bốc thăm và các role vận hành', async () => {
    const fixture = await deployDisbursementFixture();
    expect(await fixture.vault.MEMBER_DRAW_DELAY_BLOCKS()).to.equal(30n);
    expect(await fixture.vault.BLOCKHASH_WINDOW()).to.equal(256n);
    expect(await fixture.vault.MAX_DRAW_RESCHEDULES()).to.equal(2n);
    expect(await fixture.vault.MEMBER_RESPONSE_TIMEOUT()).to.equal(3_600n);
    expect(await fixture.vault.MIN_MEMBER_RESPONSE_TIMEOUT()).to.equal(60n);
    expect(await fixture.vault.MAX_MEMBER_RESPONSE_TIMEOUT()).to.equal(14_400n);
    expect(await fixture.vault.DAO_FUNDER_ROLE()).to.equal(
      fixture.ethers.id('DAO_FUNDER_ROLE')
    );
    const regulatoryRole = await fixture.vault.REGULATORY_APPROVER_ROLE();
    expect(regulatoryRole).to.equal(
      fixture.ethers.id('REGULATORY_APPROVER_ROLE')
    );
    expect(await fixture.vault.getRoleAdmin(regulatoryRole)).to.equal(
      regulatoryRole
    );
  });

  it('cách ly vai regulatory khỏi admin, vai vận hành và ghế Ủy ban', async () => {
    const fixture = await deployDisbursementFixture();
    const regulatoryRole = await fixture.vault.REGULATORY_APPROVER_ROLE();
    const finalizerRole = await fixture.vault.FINALIZER_ROLE();
    const vaultFactory = await fixture.ethers.getContractFactory(
      'EmergencyReserveVault'
    );

    await expect(
      vaultFactory.deploy(
        await fixture.governance.getAddress(),
        await fixture.executor.getAddress(),
        fixture.admin.address,
        fixture.requestCreator.address,
        fixture.daoFunder.address,
        fixture.admin.address,
        fixture.finalizer.address,
        3_600n
      )
    ).to.be.revertedWithCustomError(
      vaultFactory,
      'InvalidRegulatorySigner'
    );

    await expect(
      fixture.vault
        .connect(fixture.admin)
        .grantRole(regulatoryRole, fixture.outsider.address)
    )
      .to.be.revertedWithCustomError(
        fixture.vault,
        'AccessControlUnauthorizedAccount'
      )
      .withArgs(fixture.admin.address, regulatoryRole);
    await expect(
      fixture.vault
        .connect(fixture.regulatory)
        .grantRole(regulatoryRole, fixture.finalizer.address)
    ).to.be.revertedWithCustomError(
      fixture.vault,
      'InvalidRegulatorySigner'
    );
    await expect(
      fixture.vault
        .connect(fixture.regulatory)
        .grantRole(regulatoryRole, fixture.chair.address)
    ).to.be.revertedWithCustomError(
      fixture.vault,
      'InvalidRegulatorySigner'
    );

    await fixture.vault
      .connect(fixture.regulatory)
      .grantRole(regulatoryRole, fixture.outsider.address);
    await expect(
      fixture.vault
        .connect(fixture.admin)
        .grantRole(finalizerRole, fixture.outsider.address)
    ).to.be.revertedWithCustomError(
      fixture.vault,
      'InvalidRegulatorySigner'
    );
  });

  it('giữ lại regulatory cuối cùng và chặn cấp role cho zero address', async () => {
    const fixture = await deployDisbursementFixture();
    const regulatoryRole = await fixture.vault.REGULATORY_APPROVER_ROLE();

    await expect(
      fixture.vault
        .connect(fixture.regulatory)
        .revokeRole(regulatoryRole, fixture.regulatory.address)
    ).to.be.revertedWithCustomError(
      fixture.vault,
      'LastRegulatoryApproverCannotBeRemoved'
    );
    await expect(
      fixture.vault
        .connect(fixture.regulatory)
        .renounceRole(regulatoryRole, fixture.regulatory.address)
    ).to.be.revertedWithCustomError(
      fixture.vault,
      'LastRegulatoryApproverCannotBeRemoved'
    );
    await expect(
      fixture.vault
        .connect(fixture.regulatory)
        .grantRole(regulatoryRole, fixture.ethers.ZeroAddress)
    ).to.be.revertedWithCustomError(fixture.vault, 'InvalidAddress');

    await fixture.vault
      .connect(fixture.regulatory)
      .grantRole(regulatoryRole, fixture.outsider.address);
    await fixture.vault
      .connect(fixture.regulatory)
      .renounceRole(regulatoryRole, fixture.regulatory.address);
    expect(
      await fixture.vault.hasRole(
        regulatoryRole,
        fixture.regulatory.address
      )
    ).to.equal(false);
    expect(
      await fixture.vault.hasRole(regulatoryRole, fixture.outsider.address)
    ).to.equal(true);
    await expect(
      fixture.vault
        .connect(fixture.outsider)
        .renounceRole(regulatoryRole, fixture.outsider.address)
    ).to.be.revertedWithCustomError(
      fixture.vault,
      'LastRegulatoryApproverCannotBeRemoved'
    );
  });

  it('từ chối timeout phản hồi tạo cửa nghiền randomness hoặc vượt cửa sổ cứu trợ', async () => {
    const fixture = await deployDisbursementFixture();
    const vaultFactory = await fixture.ethers.getContractFactory(
      'EmergencyReserveVault'
    );
    const deployWithTimeout = (timeout) =>
      vaultFactory.deploy(
        fixture.governance.getAddress(),
        fixture.executor.getAddress(),
        fixture.admin.address,
        fixture.requestCreator.address,
        fixture.daoFunder.address,
        fixture.regulatory.address,
        fixture.finalizer.address,
        timeout
      );

    await expect(
      deployWithTimeout(59n)
    ).to.be.revertedWithCustomError(
      vaultFactory,
      'InvalidMemberResponseTimeout'
    );
    await expect(
      deployWithTimeout(14_401n)
    ).to.be.revertedWithCustomError(
      vaultFactory,
      'InvalidMemberResponseTimeout'
    );
  });

  it('từ chối native token trong constructor để không khóa ETH ngoài ý muốn', async () => {
    const fixture = await deployDisbursementFixture();
    const vaultFactory = await fixture.ethers.getContractFactory(
      'EmergencyReserveVault'
    );

    await expect(
      vaultFactory.deploy(
        await fixture.governance.getAddress(),
        await fixture.executor.getAddress(),
        fixture.admin.address,
        fixture.requestCreator.address,
        fixture.daoFunder.address,
        fixture.regulatory.address,
        fixture.finalizer.address,
        3_600n,
        { value: 1n }
      )
    ).to.revert(fixture.ethers);
  });

  it('chỉ DAO nạp được hạn mức hợp lệ và ABI không có đường rút ngược', async () => {
    const fixture = await deployDisbursementFixture({
      initialVaultBalance: 0n
    });
    const memo = fixture.ethers.id('DAO-FUND-EDGE');
    await expect(
      fixture.vault.connect(fixture.outsider).fundVault(1n, memo)
    )
      .to.be.revertedWithCustomError(
        fixture.vault,
        'AccessControlUnauthorizedAccount'
      )
      .withArgs(
        fixture.outsider.address,
        fixture.ethers.id('DAO_FUNDER_ROLE')
      );
    await expect(
      fixture.vault.connect(fixture.daoFunder).fundVault(0n, memo)
    ).to.be.revertedWithCustomError(fixture.vault, 'InvalidAmount');
    await expect(
      fixture.vault
        .connect(fixture.daoFunder)
        .fundVault(1n, fixture.ethers.ZeroHash)
    ).to.be.revertedWithCustomError(fixture.vault, 'InvalidReference');

    await expect(
      fixture.vault.connect(fixture.daoFunder).fundVault(123n, memo)
    )
      .to.emit(fixture.vault, 'VaultFunded')
      .withArgs(fixture.daoFunder.address, 123n, memo, 123n);
    expect(await fixture.vault.vaultBalance()).to.equal(123n);
    await expect(
      fixture.vault.connect(fixture.daoFunder).fundVault(123n, memo)
    ).to.be.revertedWithCustomError(
      fixture.vault,
      'FundingMemoAlreadyProcessed'
    );
    expect(fixture.vault.interface.getFunction('emergencyWithdraw')).to.equal(
      null
    );
  });

  it('chặn người lạ, vendorRef lặp và nhiều request mở trên cùng dự án', async () => {
    const fixture = await deployDisbursementFixture();
    const vendorRef = fixture.ethers.id('UNIQUE-EMERGENCY-VENDOR');

    await expect(
      fixture.vault
        .connect(fixture.outsider)
        .createEmergencyRequest(1n, 10_000_000n, vendorRef)
    )
      .to.be.revertedWithCustomError(
        fixture.vault,
        'AccessControlUnauthorizedAccount'
      )
      .withArgs(
        fixture.outsider.address,
        fixture.ethers.id('REQUEST_CREATOR_ROLE')
      );

    await fixture.vault
      .connect(fixture.requestCreator)
      .createEmergencyRequest(1n, 10_000_000n, vendorRef);
    expect(await fixture.vault.processedVendorReference(vendorRef)).to.equal(
      true
    );

    await expect(
      fixture.vault
        .connect(fixture.requestCreator)
        .createEmergencyRequest(1n, 10_000_000n, vendorRef)
    ).to.be.revertedWithCustomError(
      fixture.vault,
      'VendorReferenceAlreadyUsed'
    );
    await expect(
      fixture.vault
        .connect(fixture.requestCreator)
        .createEmergencyRequest(
          1n,
          10_000_000n,
          fixture.ethers.id('SECOND-EMERGENCY-VENDOR')
        )
    ).to.be.revertedWithCustomError(
      fixture.vault,
      'DuplicateProjectPending'
    );
  });

  it('chỉ bốc sau drawBlock, tính lại được từ blockhash và không bốc lần hai', async () => {
    const fixture = await deployDisbursementFixture();
    const vendorRef = fixture.ethers.id('DRAW-VENDOR');
    await fixture.vault
      .connect(fixture.requestCreator)
      .createEmergencyRequest(1n, 10_000_000n, vendorRef);
    const request = await fixture.vault.getRequest(1n);
    await expect(
      fixture.vault.connect(fixture.outsider).drawMember(1n)
    ).to.be.revertedWithCustomError(fixture.vault, 'DrawTooEarly');

    await fixture.ethers.provider.send('hardhat_mine', ['0x1e']);
    const drawBlock = await fixture.ethers.provider.getBlock(
      Number(request.drawBlock)
    );
    const seed = fixture.ethers.keccak256(
      fixture.ethers.AbiCoder.defaultAbiCoder().encode(
        ['bytes32', 'uint256', 'address'],
        [drawBlock.hash, 1n, await fixture.vault.getAddress()]
      )
    );
    const memberIndex = BigInt(seed) & 3n;
    await expect(fixture.vault.connect(fixture.outsider).drawMember(1n))
      .to.emit(fixture.vault, 'MemberDrawn')
      .withArgs(
        1n,
        request.drawBlock,
        seed,
        memberIndex,
        fixture.members[Number(memberIndex)].address
      );
    await expect(
      fixture.vault.connect(fixture.outsider).drawMember(1n)
    ).to.be.revertedWithCustomError(fixture.vault, 'MemberAlreadyDrawn');
  });

  it('cho relayer bất kỳ phục hồi blockhash hết hạn tối đa hai lần rồi buộc hết hạn hồ sơ', async () => {
    const fixture = await deployDisbursementFixture();
    const vendorRef = fixture.ethers.id('RESCHEDULE-VENDOR');
    await fixture.vault
      .connect(fixture.requestCreator)
      .createEmergencyRequest(
        1n,
        10_000_000n,
        vendorRef
    );
    await expect(
      fixture.vault.connect(fixture.outsider).rescheduleDraw(1n)
    ).to.be.revertedWithCustomError(fixture.vault, 'DrawRecoveryUnavailable');

    for (let rescheduleCount = 1; rescheduleCount <= 2; rescheduleCount += 1) {
      await fixture.ethers.provider.send('hardhat_mine', ['0x11f']);
      await expect(
        fixture.vault.connect(fixture.outsider).rescheduleDraw(1n)
      ).to.emit(fixture.vault, 'DrawRescheduled');
      expect((await fixture.vault.getRequest(1n)).rescheduleCount).to.equal(
        BigInt(rescheduleCount)
      );
    }

    await fixture.ethers.provider.send('hardhat_mine', ['0x11f']);
    await expect(
      fixture.vault.connect(fixture.outsider).rescheduleDraw(1n)
    ).to.be.revertedWithCustomError(
      fixture.vault,
      'DrawRescheduleLimitReached'
    );
    await expect(
      fixture.vault.connect(fixture.outsider).expireEmergencyRequest(1n)
    ).to.emit(fixture.vault, 'EmergencyRequestExpired');
    expect((await fixture.vault.getRequest(1n)).expired).to.equal(true);
  });

  it('bốc lại tối đa hai lần khi Thành viên không phản hồi rồi cho hết hạn permissionless', async () => {
    const fixture = await deployDisbursementFixture();
    const emergency = await createAndDrawEmergency(
      fixture,
      10_000_000n,
      fixture.ethers.id('MEMBER-NON-RESPONSE')
    );
    const signatures = await buildEmergencySignatures(
      fixture,
      emergency.requestId,
      emergency.request,
      80_000n
    );

    await expect(
      fixture.vault
        .connect(fixture.outsider)
        .rescheduleDraw(emergency.requestId)
    ).to.be.revertedWithCustomError(
      fixture.vault,
      'DrawRecoveryUnavailable'
    );
    await fixture.vault
      .connect(fixture.admin)
      .revokeRole(
        await fixture.vault.REQUEST_CREATOR_ROLE(),
        fixture.requestCreator.address
      );

    for (let rescheduleCount = 1; rescheduleCount <= 2; rescheduleCount += 1) {
      await fixture.ethers.provider.send('evm_increaseTime', [3_601]);
      if (rescheduleCount === 1) {
        await expect(
          fixture.vault.approveEmergency(
            emergency.requestId,
            signatures.chairSignature,
            signatures.memberSignature,
            signatures.regulatorySignature
          )
        ).to.be.revertedWithCustomError(
          fixture.vault,
          'MemberResponseExpired'
        );
        expect(
          await fixture.vault.nonceBitmap(fixture.chair.address, 312n)
        ).to.equal(0n);
      }
      await expect(
        fixture.vault
          .connect(fixture.outsider)
          .rescheduleDraw(emergency.requestId)
      ).to.emit(fixture.vault, 'DrawRescheduled');
      const rescheduledRequest = await fixture.vault.getRequest(
        emergency.requestId
      );
      expect(rescheduledRequest.rescheduleCount).to.equal(
        BigInt(rescheduleCount)
      );
      expect(rescheduledRequest.drawnMember).to.equal(
        fixture.ethers.ZeroAddress
      );
      expect(rescheduledRequest.memberResponseDeadline).to.equal(0n);
      await fixture.ethers.provider.send('hardhat_mine', ['0x1e']);
      await fixture.vault.drawMember(emergency.requestId);
    }

    await fixture.ethers.provider.send('evm_increaseTime', [3_601]);
    await expect(
      fixture.vault
        .connect(fixture.outsider)
        .rescheduleDraw(emergency.requestId)
    ).to.be.revertedWithCustomError(
      fixture.vault,
      'DrawRescheduleLimitReached'
    );
    await expect(
      fixture.vault
        .connect(fixture.outsider)
        .expireEmergencyRequest(emergency.requestId)
    ).to.emit(fixture.vault, 'EmergencyRequestExpired');

    await fixture.vault
      .connect(fixture.admin)
      .grantRole(
        await fixture.vault.REQUEST_CREATOR_ROLE(),
        fixture.requestCreator.address
      );
    await expect(
      fixture.vault
        .connect(fixture.requestCreator)
        .createEmergencyRequest(
          1n,
          1_000_000n,
          fixture.ethers.id('AFTER-MEMBER-NON-RESPONSE')
        )
    ).to.emit(fixture.vault, 'EmergencyRequestCreated');
  });

  it('relayer lạ duyệt được nhưng chỉ finalizer mới chốt burn sau đối soát PayOS', async () => {
    const fixture = await deployDisbursementFixture();
    const { requestId, request } = await createAndDrawEmergency(
      fixture,
      60_000_000n
    );
    const signatures = await buildEmergencySignatures(
      fixture,
      requestId,
      request
    );

    await expect(
      fixture.vault.connect(fixture.outsider).approveEmergency(
        requestId,
        signatures.chairSignature,
        signatures.memberSignature,
        signatures.regulatorySignature
      )
    ).to.emit(fixture.vault, 'EmergencyApproved');

    expect(await fixture.executor.spentTotal(1n)).to.equal(0n);
    expect(await fixture.executor.reservedEmergencyAmount(1n)).to.equal(
      60_000_000n
    );
    expect(
      await fixture.executor.emergencyReservationCommitment(requestId)
    ).to.equal(
      buildEmergencyReservationCommitment(
        fixture,
        requestId,
        request.projectId,
        request.amount,
        request.vendorRef
      )
    );
    expect((await fixture.vault.getRequest(requestId)).approved).to.equal(true);
    await expect(
      fixture.vault
        .connect(fixture.outsider)
        .finalizeEmergencyRequest(requestId, 1n)
    ).to.be.revertedWithCustomError(
      fixture.vault,
      'AccessControlUnauthorizedAccount'
    );

    await expect(finalizeApprovedEmergency(fixture, requestId)).to.emit(
      fixture.vault,
      'EmergencyFinalized'
    );
    expect(await fixture.executor.spentTotal(1n)).to.equal(60_000_000n);
    expect(
      await fixture.executor.emergencyReservationCommitment(requestId)
    ).to.equal(fixture.ethers.ZeroHash);
    expect(await fixture.vault.vaultBalance()).to.equal(
      fixture.initialVaultBalance
    );
    expect(await fixture.executor.isProjectFrozen(1n)).to.equal(true);
    expect(
      await fixture.token.balanceOf(await fixture.ranking.getAddress())
    ).to.equal(40_000_000n);
    expect((await fixture.vault.getRequest(requestId)).executed).to.equal(true);
    await expect(
      fixture.vault
        .connect(fixture.requestCreator)
        .createEmergencyRequest(
          1n,
          1_000_000n,
          fixture.ethers.id('BLOCKED-BY-EVIDENCE-LOCK')
      )
    ).to.be.revertedWithCustomError(fixture.vault, 'ProjectIsFrozen');
  });

  it('không finalize khi Vault đang pause và giữ nguyên reservation', async () => {
    const fixture = await deployDisbursementFixture();
    const emergency = await createAndDrawEmergency(fixture, 10_000_000n);
    const signatures = await buildEmergencySignatures(
      fixture,
      emergency.requestId,
      emergency.request,
      260n
    );
    await fixture.vault.approveEmergency(
      emergency.requestId,
      signatures.chairSignature,
      signatures.memberSignature,
      signatures.regulatorySignature
    );

    await fixture.vault.connect(fixture.admin).pauseContract();
    await expect(
      finalizeApprovedEmergency(fixture, emergency.requestId)
    ).to.be.revertedWithCustomError(fixture.vault, 'EnforcedPause');
    expect((await fixture.vault.getRequest(emergency.requestId)).executed).to.equal(
      false
    );
    expect(await fixture.vault.reservedVaultBalance()).to.equal(
      10_000_000n
    );
    expect(await fixture.executor.spentTotal(1n)).to.equal(0n);
  });

  it('không finalize khi CommitteeGovernance đang pause và giữ nguyên reservation', async () => {
    const fixture = await deployDisbursementFixture();
    const emergency = await createAndDrawEmergency(fixture, 10_000_000n);
    const signatures = await buildEmergencySignatures(
      fixture,
      emergency.requestId,
      emergency.request,
      280n
    );
    await fixture.vault.approveEmergency(
      emergency.requestId,
      signatures.chairSignature,
      signatures.memberSignature,
      signatures.regulatorySignature
    );

    await pauseGovernance(fixture, 21_000n);
    await expect(
      finalizeApprovedEmergency(fixture, emergency.requestId)
    ).to.be.revertedWithCustomError(fixture.vault, 'GovernancePaused');
    expect((await fixture.vault.getRequest(emergency.requestId)).executed).to.equal(
      false
    );
    expect(await fixture.vault.reservedVaultBalance()).to.equal(
      10_000_000n
    );
    expect(await fixture.executor.spentTotal(1n)).to.equal(0n);
  });

  it('khóa đúng tham số reservation và từ chối dữ liệu bị sửa giữa hai pha', async () => {
    const fixture = await deployDisbursementFixture();
    const emergency = await createAndDrawEmergency(fixture, 10_000_000n);
    const signatures = await buildEmergencySignatures(
      fixture,
      emergency.requestId,
      emergency.request,
      150n
    );
    await fixture.vault.approveEmergency(
      emergency.requestId,
      signatures.chairSignature,
      signatures.memberSignature,
      signatures.regulatorySignature
    );

    const vaultAddress = await fixture.vault.getAddress();
    await fixture.ethers.provider.send('hardhat_impersonateAccount', [
      vaultAddress
    ]);
    await fixture.ethers.provider.send('hardhat_setBalance', [
      vaultAddress,
      '0x56BC75E2D63100000'
    ]);
    const vaultSigner = await fixture.ethers.getSigner(vaultAddress);

    await expect(
      fixture.executor.connect(vaultSigner).finalizeEmergencyAdvance(
        emergency.requestId,
        1n,
        emergency.request.amount + 1n,
        emergency.vendorRef,
        99n
      )
    ).to.be.revertedWithCustomError(
      fixture.executor,
      'EmergencyReservationMismatch'
    );
    expect(await fixture.executor.spentTotal(1n)).to.equal(0n);
    expect(
      await fixture.executor.emergencyReservationCommitment(
        emergency.requestId
      )
    ).to.not.equal(fixture.ethers.ZeroHash);

    await fixture.ethers.provider.send('hardhat_stopImpersonatingAccount', [
      vaultAddress
    ]);
    await finalizeApprovedEmergency(fixture, emergency.requestId, 99n);
    expect(await fixture.executor.spentTotal(1n)).to.equal(10_000_000n);
  });

  it('chấp nhận đúng biên amount bằng thanh khoản Vault và chữ ký tại deadline', async () => {
    const amount = 10_000_000n;
    const fixture = await deployDisbursementFixture({
      initialVaultBalance: amount
    });
    const { requestId, request } = await createAndDrawEmergency(
      fixture,
      amount,
      fixture.ethers.id('EXACT-BOUNDARY-VENDOR')
    );
    const latestBlock = await fixture.ethers.provider.getBlock('latest');
    const deadline = BigInt(latestBlock.timestamp) + 100n;
    const signatures = await buildEmergencySignatures(
      fixture,
      requestId,
      request,
      50_000n,
      deadline
    );
    await fixture.ethers.provider.send('evm_setNextBlockTimestamp', [
      Number(deadline)
    ]);

    await expect(
      fixture.vault.approveEmergency(
        requestId,
        signatures.chairSignature,
        signatures.memberSignature,
        signatures.regulatorySignature
      )
    ).to.emit(fixture.vault, 'EmergencyApproved');
    expect(await fixture.vault.vaultBalance()).to.equal(amount);
  });

  it('chặn Ủy viên không được bốc và chặn một ví đóng hai vai', async () => {
    const fixture = await deployDisbursementFixture();
    const { requestId, request } = await createAndDrawEmergency(
      fixture,
      10_000_000n
    );
    const signatures = await buildEmergencySignatures(
      fixture,
      requestId,
      request
    );
    const wrongMember = fixture.members.find(
      (member) =>
        member.address.toLowerCase() !== request.drawnMember.toLowerCase()
    );
    const wrongMemberSignature = await signEmergencyApproval(
      fixture,
      wrongMember,
      requestId,
      request,
      50n
    );
    await expect(
      fixture.vault.approveEmergency(
        requestId,
        signatures.chairSignature,
        wrongMemberSignature,
        signatures.regulatorySignature
      )
    ).to.be.revertedWithCustomError(
      fixture.vault,
      'InvalidDrawnMemberSigner'
    );

    const duplicateRegulatorySignature = await signEmergencyApproval(
      fixture,
      fixture.chair,
      requestId,
      request,
      51n
    );
    await expect(
      fixture.vault.approveEmergency(
        requestId,
        signatures.chairSignature,
        signatures.memberSignature,
        duplicateRegulatorySignature
      )
    ).to.be.revertedWithCustomError(fixture.vault, 'DuplicateSigner');

    const missingRegulatorySignature = {
      signer: fixture.ethers.ZeroAddress,
      nonce: 0n,
      deadline: 4_000_000_000n,
      signature: '0x'
    };
    await expect(
      fixture.vault.approveEmergency(
        requestId,
        signatures.chairSignature,
        signatures.memberSignature,
        missingRegulatorySignature
      )
    ).to.be.revertedWithCustomError(
      fixture.vault,
      'InvalidRegulatorySigner'
    );
  });

  it('chặn chữ ký hợp lệ về vai trò nhưng đã ký trên amount bị sửa', async () => {
    const fixture = await deployDisbursementFixture();
    const { requestId, request } = await createAndDrawEmergency(
      fixture,
      10_000_000n
    );
    const signatures = await buildEmergencySignatures(
      fixture,
      requestId,
      request
    );
    const tamperedRegulatorySignature = await signEmergencyApproval(
      fixture,
      fixture.regulatory,
      requestId,
      {
        projectId: request.projectId,
        amount: request.amount + 1n,
        vendorRef: request.vendorRef,
        drawnMember: request.drawnMember
      },
      2n
    );

    await expect(
      fixture.vault.approveEmergency(
        requestId,
        signatures.chairSignature,
        signatures.memberSignature,
        tamperedRegulatorySignature
      )
    ).to.be.revertedWithCustomError(fixture.vault, 'InvalidSignature');
    expect(
      await fixture.vault.nonceBitmap(fixture.chair.address, 0n)
    ).to.equal(0n);
  });

  it('từ chối chữ ký Vault được tạo cho chain hoặc contract khác', async () => {
    const fixture = await deployDisbursementFixture();
    const { requestId, request } = await createAndDrawEmergency(
      fixture,
      10_000_000n
    );
    const drawnMember = findSignerByAddress(fixture, request.drawnMember);
    const signers = [fixture.chair, drawnMember, fixture.regulatory];
    const network = await fixture.ethers.provider.getNetwork();

    /** Ký đủ ba vai trên domain bị ghi đè để kiểm tra fail-closed. */
    const signWithDomain = async (domainOverride) =>
      Promise.all(
        signers.map((signer, index) =>
          signEmergencyApproval(
            fixture,
            signer,
            requestId,
            request,
            70n + BigInt(index),
            4_000_000_000n,
            domainOverride
          )
        )
      );
    const wrongChainSignatures = await signWithDomain({
      chainId: network.chainId + 1n
    });
    await expect(
      fixture.vault.approveEmergency(requestId, ...wrongChainSignatures)
    ).to.be.revertedWithCustomError(fixture.vault, 'InvalidSignature');

    const wrongContractSignatures = await signWithDomain({
      verifyingContract: await fixture.executor.getAddress()
    });
    await expect(
      fixture.vault.approveEmergency(requestId, ...wrongContractSignatures)
    ).to.be.revertedWithCustomError(fixture.vault, 'InvalidSignature');
    expect(
      await fixture.vault.nonceBitmap(fixture.chair.address, 0n)
    ).to.equal(0n);
  });

  it('khóa theo CommitteeGovernance pause và không tiêu nonce khi bị chặn', async () => {
    const fixture = await deployDisbursementFixture();
    const { requestId, request } = await createAndDrawEmergency(
      fixture,
      10_000_000n
    );
    const signatures = await buildEmergencySignatures(
      fixture,
      requestId,
      request,
      100n
    );
    await pauseGovernance(fixture);

    await expect(
      fixture.vault.connect(fixture.outsider).approveEmergency(
        requestId,
        signatures.chairSignature,
        signatures.memberSignature,
        signatures.regulatorySignature
      )
    ).to.be.revertedWithCustomError(fixture.vault, 'GovernancePaused');
    expect(
      await fixture.vault.nonceBitmap(fixture.chair.address, 0n)
    ).to.equal(0n);
  });

  it('rollback bước finalize khi burn thất bại và cho retry mà không cần ký lại', async () => {
    const fixture = await deployDisbursementFixture();
    const { requestId, request } = await createAndDrawEmergency(
      fixture,
      10_000_000n
    );
    const signatures = await buildEmergencySignatures(
      fixture,
      requestId,
      request,
      200n
    );
    await fixture.vault.connect(fixture.outsider).approveEmergency(
      requestId,
      signatures.chairSignature,
      signatures.memberSignature,
      signatures.regulatorySignature
    );
    await fixture.token.connect(fixture.admin).pauseContract();

    await expect(
      finalizeApprovedEmergency(fixture, requestId)
    ).to.be.revertedWithCustomError(fixture.token, 'EnforcedPause');
    expect(await fixture.executor.spentTotal(1n)).to.equal(0n);
    expect((await fixture.vault.getRequest(requestId)).executed).to.equal(false);
    expect((await fixture.vault.getRequest(requestId)).approved).to.equal(true);
    expect(await fixture.executor.reservedEmergencyAmount(1n)).to.equal(
      10_000_000n
    );
    expect(
      await fixture.vault.nonceBitmap(fixture.chair.address, 0n)
    ).to.not.equal(0n);

    await fixture.token.connect(fixture.admin).unpauseContract();
    await finalizeApprovedEmergency(fixture, requestId);
    expect(await fixture.executor.spentTotal(1n)).to.equal(10_000_000n);
  });

  it('chỉ finalizer dùng được ba chữ ký để hủy khoản đã duyệt khi circuit breaker đang bật', async () => {
    const fixture = await deployDisbursementFixture();
    const emergency = await createAndDrawEmergency(fixture, 10_000_000n);
    const approvalSignatures = await buildEmergencySignatures(
      fixture,
      emergency.requestId,
      emergency.request,
      300n
    );
    await fixture.vault.approveEmergency(
      emergency.requestId,
      approvalSignatures.chairSignature,
      approvalSignatures.memberSignature,
      approvalSignatures.regulatorySignature
    );

    const approvedRequest = await fixture.vault.getRequest(emergency.requestId);
    const drawnMember = findSignerByAddress(
      fixture,
      approvedRequest.drawnMember
    );
    const reasonHash = fixture.ethers.id('PAYOS-PERMANENT-FAILURE');
    const cancellationSignatures = await Promise.all([
      signEmergencyCancellation(
        fixture,
        fixture.chair,
        emergency.requestId,
        approvedRequest,
        reasonHash,
        400n
      ),
      signEmergencyCancellation(
        fixture,
        drawnMember,
        emergency.requestId,
        approvedRequest,
        reasonHash,
        401n
      ),
      signEmergencyCancellation(
        fixture,
        fixture.regulatory,
        emergency.requestId,
        approvedRequest,
        reasonHash,
        402n
      )
    ]);
    await pauseGovernance(fixture, 20_000n);
    await fixture.executor.connect(fixture.admin).pauseContract();
    await fixture.vault.connect(fixture.admin).pauseContract();

    await expect(
      fixture.vault.connect(fixture.outsider).cancelApprovedEmergency(
        emergency.requestId,
        reasonHash,
        cancellationSignatures[0],
        cancellationSignatures[1],
        cancellationSignatures[2]
      )
    )
      .to.be.revertedWithCustomError(
        fixture.vault,
        'AccessControlUnauthorizedAccount'
      )
      .withArgs(
        fixture.outsider.address,
        fixture.ethers.id('FINALIZER_ROLE')
      );
    await expect(
      fixture.vault.connect(fixture.finalizer).cancelApprovedEmergency(
        emergency.requestId,
        reasonHash,
        cancellationSignatures[0],
        cancellationSignatures[1],
        cancellationSignatures[2]
      )
    )
      .to.emit(fixture.vault, 'EmergencyCancelled')
      .withArgs(
        emergency.requestId,
        1n,
        emergency.vendorRef,
        reasonHash
      );
    const cancelledRequest = await fixture.vault.getRequest(
      emergency.requestId
    );
    expect(cancelledRequest.expired).to.equal(true);
    expect(cancelledRequest.approved).to.equal(false);
    expect(await fixture.vault.reservedVaultBalance()).to.equal(0n);
    expect(await fixture.executor.reservedEmergencyAmount(1n)).to.equal(0n);
    expect(
      await fixture.executor.emergencyReservationCommitment(
        emergency.requestId
      )
    ).to.equal(fixture.ethers.ZeroHash);
    expect(await fixture.executor.spentTotal(1n)).to.equal(0n);

    await fixture.vault.connect(fixture.admin).unpauseContract();
    await fixture.executor.connect(fixture.admin).unpauseContract();
    await expect(
      finalizeApprovedEmergency(fixture, emergency.requestId)
    ).to.be.revertedWithCustomError(fixture.vault, 'RequestExpired');
  });

  it('không cho chữ ký hủy giải phóng reservation sau khi PayOS đã được finalize', async () => {
    const fixture = await deployDisbursementFixture();
    const emergency = await createAndDrawEmergency(fixture, 10_000_000n);
    const approvalSignatures = await buildEmergencySignatures(
      fixture,
      emergency.requestId,
      emergency.request,
      50_000n
    );
    await fixture.vault.approveEmergency(
      emergency.requestId,
      approvalSignatures.chairSignature,
      approvalSignatures.memberSignature,
      approvalSignatures.regulatorySignature
    );

    const approvedRequest = await fixture.vault.getRequest(emergency.requestId);
    const drawnMember = findSignerByAddress(
      fixture,
      approvedRequest.drawnMember
    );
    const reasonHash = fixture.ethers.id('STALE-PAYOS-FAILURE');
    const cancellationSignatures = await Promise.all([
      signEmergencyCancellation(
        fixture,
        fixture.chair,
        emergency.requestId,
        approvedRequest,
        reasonHash,
        51_000n
      ),
      signEmergencyCancellation(
        fixture,
        drawnMember,
        emergency.requestId,
        approvedRequest,
        reasonHash,
        51_001n
      ),
      signEmergencyCancellation(
        fixture,
        fixture.regulatory,
        emergency.requestId,
        approvedRequest,
        reasonHash,
        51_002n
      )
    ]);

    await finalizeApprovedEmergency(fixture, emergency.requestId, 51_100n);
    await expect(
      fixture.vault.connect(fixture.finalizer).cancelApprovedEmergency(
        emergency.requestId,
        reasonHash,
        cancellationSignatures[0],
        cancellationSignatures[1],
        cancellationSignatures[2]
      )
    ).to.be.revertedWithCustomError(fixture.vault, 'RequestAlreadyExecuted');
    expect(await fixture.executor.spentTotal(1n)).to.equal(10_000_000n);
    expect(await fixture.vault.reservedVaultBalance()).to.equal(0n);
    expect(await fixture.executor.reservedEmergencyAmount(1n)).to.equal(0n);
  });

  it('cho 5/5 roster hiện tại và regulatory mới giải phóng khoản đã duyệt bị kẹt', async () => {
    const fixture = await deployDisbursementFixture();
    const emergency = await createAndDrawEmergency(fixture, 10_000_000n);
    const approvalSignatures = await buildEmergencySignatures(
      fixture,
      emergency.requestId,
      emergency.request,
      90_000n
    );
    await fixture.vault.approveEmergency(
      emergency.requestId,
      approvalSignatures.chairSignature,
      approvalSignatures.memberSignature,
      approvalSignatures.regulatorySignature
    );

    const regulatoryRole = await fixture.vault.REGULATORY_APPROVER_ROLE();
    await fixture.vault
      .connect(fixture.regulatory)
      .grantRole(regulatoryRole, fixture.outsider.address);
    await fixture.vault
      .connect(fixture.regulatory)
      .revokeRole(regulatoryRole, fixture.regulatory.address);
    const approvedRequest = await fixture.vault.getRequest(emergency.requestId);
    const recoveryEpoch = await fixture.governance.committeeEpoch();
    const reasonHash = fixture.ethers.id('RECOVER-UNAVAILABLE-SIGNER');
    const recoverySignatures = await Promise.all(
      [fixture.chair, ...fixture.members, fixture.outsider].map(
        (signer, index) =>
          signEmergencyRecovery(
            fixture,
            signer,
            emergency.requestId,
            approvedRequest,
            reasonHash,
            recoveryEpoch,
            91_000n + BigInt(index)
          )
      )
    );

    await expect(
      fixture.vault.connect(fixture.finalizer).recoverApprovedEmergency(
        emergency.requestId,
        reasonHash,
        recoverySignatures.slice(0, 4),
        recoverySignatures[5]
      )
    ).to.be.revertedWithCustomError(
      fixture.vault,
      'RecoveryRequiresUnanimity'
    );
    await expect(
      fixture.vault.connect(fixture.finalizer).recoverApprovedEmergency(
        emergency.requestId,
        reasonHash,
        [
          ...recoverySignatures.slice(0, 4),
          recoverySignatures[0]
        ],
        recoverySignatures[5]
      )
    ).to.be.revertedWithCustomError(fixture.vault, 'DuplicateSigner');
    await expect(
      fixture.vault.connect(fixture.daoFunder).recoverApprovedEmergency(
        emergency.requestId,
        reasonHash,
        recoverySignatures.slice(0, 5),
        recoverySignatures[5]
      )
    )
      .to.be.revertedWithCustomError(
        fixture.vault,
        'AccessControlUnauthorizedAccount'
      )
      .withArgs(
        fixture.daoFunder.address,
        fixture.ethers.id('FINALIZER_ROLE')
      );
    await fixture.executor.connect(fixture.admin).pauseContract();
    await fixture.vault.connect(fixture.admin).pauseContract();
    await expect(
      fixture.vault.connect(fixture.finalizer).recoverApprovedEmergency(
        emergency.requestId,
        reasonHash,
        recoverySignatures.slice(0, 5),
        recoverySignatures[5]
      )
    )
      .to.emit(fixture.vault, 'EmergencyRecovered')
      .withArgs(
        emergency.requestId,
        1n,
        emergency.vendorRef,
        reasonHash,
        recoveryEpoch,
        fixture.outsider.address
      );

    const recoveredRequest = await fixture.vault.getRequest(
      emergency.requestId
    );
    expect(recoveredRequest.expired).to.equal(true);
    expect(recoveredRequest.approved).to.equal(false);
    expect(await fixture.vault.reservedVaultBalance()).to.equal(0n);
    expect(await fixture.executor.reservedEmergencyAmount(1n)).to.equal(0n);
    expect(await fixture.executor.spentTotal(1n)).to.equal(0n);
  });

  it('chặn theo thanh khoản Vault và bắt buộc amount nhỏ hơn ngân sách dự án', async () => {
    const liquidityFixture = await deployDisbursementFixture({
      initialVaultBalance: 5_000_000n
    });
    const liquidityRequest = await createAndDrawEmergency(
      liquidityFixture,
      6_000_000n
    );
    const liquiditySignatures = await buildEmergencySignatures(
      liquidityFixture,
      liquidityRequest.requestId,
      liquidityRequest.request
    );
    await expect(
      liquidityFixture.vault.approveEmergency(
        liquidityRequest.requestId,
        liquiditySignatures.chairSignature,
        liquiditySignatures.memberSignature,
        liquiditySignatures.regulatorySignature
      )
    ).to.be.revertedWithCustomError(
      liquidityFixture.vault,
      'InsufficientVaultLiquidity'
    );

    const budgetFixture = await deployDisbursementFixture();
    const exactBudgetRequest = await createAndDrawEmergency(
      budgetFixture,
      97_000_000n
    );
    const budgetSignatures = await buildEmergencySignatures(
      budgetFixture,
      exactBudgetRequest.requestId,
      exactBudgetRequest.request
    );
    await expect(
      budgetFixture.vault.approveEmergency(
        exactBudgetRequest.requestId,
        budgetSignatures.chairSignature,
        budgetSignatures.memberSignature,
        budgetSignatures.regulatorySignature
      )
    ).to.be.revertedWithCustomError(
      budgetFixture.executor,
      'InsufficientProjectBudget'
    );
    expect((await budgetFixture.vault.getRequest(1n)).executed).to.equal(false);
  });

  it('chặn phát lại nonce đã dùng ở một hồ sơ khẩn cấp khác', async () => {
    const fixture = await deployDisbursementFixture();
    const first = await createAndDrawEmergency(
      fixture,
      10_000_000n,
      fixture.ethers.id('REPLAY-VENDOR-1')
    );
    const firstSignatures = await buildEmergencySignatures(
      fixture,
      first.requestId,
      first.request,
      0n
    );
    await fixture.vault.approveEmergency(
      first.requestId,
      firstSignatures.chairSignature,
      firstSignatures.memberSignature,
      firstSignatures.regulatorySignature
    );
    await finalizeApprovedEmergency(fixture, first.requestId);

    const evidenceSubject = await fixture.executor.evidenceClearSubjectId(1n, 0n);
    const clearSignatures = await signCommitteeDecision(
      fixture,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      {
        kind: DECISION_KIND.Disbursement,
        subjectId: evidenceSubject,
        approved: true,
        reasonHash: DEFAULT_REASON,
        nonceBase: 1_000n
      }
    );
    await fixture.executor.clearEvidenceLock(
      1n,
      0n,
      DEFAULT_REASON,
      clearSignatures
    );

    const second = await createAndDrawEmergency(
      fixture,
      10_000_000n,
      fixture.ethers.id('REPLAY-VENDOR-2')
    );
    const secondSignatures = await buildEmergencySignatures(
      fixture,
      second.requestId,
      second.request,
      100n
    );
    await expect(
      fixture.vault.approveEmergency(
        second.requestId,
        firstSignatures.chairSignature,
        secondSignatures.memberSignature,
        secondSignatures.regulatorySignature
      )
    ).to.be.revertedWithCustomError(fixture.vault, 'NonceAlreadyUsed');
  });
});

describe('EmergencyReserveVault — gas regression', () => {
  it('giữ các đường ghi trạng thái chính dưới trần gas đã đo', async () => {
    const fixture = await deployDisbursementFixture();
    const fundTransaction = await fixture.vault
      .connect(fixture.daoFunder)
      .fundVault(1n, fixture.ethers.id('GAS-REGRESSION-FUND'));
    const fundGasUsed = (await fundTransaction.wait()).gasUsed;
    expect(fundGasUsed).to.be.lessThan(
      MAX_FUND_VAULT_GAS
    );

    const createTransaction = await fixture.vault
      .connect(fixture.requestCreator)
      .createEmergencyRequest(
        1n,
        10_000_000n,
        fixture.ethers.id('GAS-REGRESSION-VENDOR')
      );
    const createGasUsed = (await createTransaction.wait()).gasUsed;
    expect(createGasUsed).to.be.lessThan(
      MAX_CREATE_EMERGENCY_REQUEST_GAS
    );

    await fixture.ethers.provider.send('hardhat_mine', ['0x1e']);
    const drawTransaction = await fixture.vault
      .connect(fixture.outsider)
      .drawMember(1n);
    const drawGasUsed = (await drawTransaction.wait()).gasUsed;
    expect(drawGasUsed).to.be.lessThan(
      MAX_DRAW_MEMBER_GAS
    );

    const request = await fixture.vault.getRequest(1n);
    const signatures = await buildEmergencySignatures(
      fixture,
      1n,
      request
    );
    const approveTransaction = await fixture.vault
      .connect(fixture.outsider)
      .approveEmergency(
        1n,
        signatures.chairSignature,
        signatures.memberSignature,
        signatures.regulatorySignature
      );
    const approveGasUsed = (await approveTransaction.wait()).gasUsed;
    expect(approveGasUsed).to.be.lessThan(
      MAX_APPROVE_EMERGENCY_GAS
    );
    const finalizeTransaction = await finalizeApprovedEmergency(fixture, 1n);
    const finalizeGasUsed = (await finalizeTransaction.wait()).gasUsed;
    expect(finalizeGasUsed).to.be.lessThan(MAX_FINALIZE_EMERGENCY_GAS);

    const evidenceSubject = await fixture.executor.evidenceClearSubjectId(
      1n,
      0n
    );
    const clearSignatures = await signCommitteeDecision(
      fixture,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      {
        kind: DECISION_KIND.Disbursement,
        subjectId: evidenceSubject,
        approved: true,
        reasonHash: DEFAULT_REASON,
        nonceBase: 30_000n
      }
    );
    const clearTransaction = await fixture.executor.clearEvidenceLock(
      1n,
      0n,
      DEFAULT_REASON,
      clearSignatures
    );
    const clearGasUsed = (await clearTransaction.wait()).gasUsed;
    expect(approveGasUsed + finalizeGasUsed + clearGasUsed).to.be.lessThan(
      MAX_EMERGENCY_EVIDENCE_CYCLE_GAS
    );

  });
});

describe('DisbursementExecutor — khoá chứng từ động 3/5 và 5/5', () => {
  it('dùng chung spentTotal nhưng khoản ứng không được né trần 25% đợt thường đầu', async () => {
    const fixture = await deployDisbursementFixture({
      raisedAmount: 200_000_000n
    });
    const emergency = await createAndDrawEmergency(
      fixture,
      60_000_000n
    );
    const emergencySignatures = await buildEmergencySignatures(
      fixture,
      emergency.requestId,
      emergency.request
    );
    await fixture.vault.approveEmergency(
      emergency.requestId,
      emergencySignatures.chairSignature,
      emergencySignatures.memberSignature,
      emergencySignatures.regulatorySignature
    );
    await finalizeApprovedEmergency(fixture, emergency.requestId);

    const evidenceSubject = await fixture.executor.evidenceClearSubjectId(1n, 0n);
    const clearSignatures = await signCommitteeDecision(
      fixture,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      {
        kind: DECISION_KIND.Disbursement,
        subjectId: evidenceSubject,
        approved: true,
        reasonHash: DEFAULT_REASON,
        nonceBase: 900n
      }
    );
    await fixture.executor.clearEvidenceLock(
      1n,
      0n,
      DEFAULT_REASON,
      clearSignatures
    );
    expect(await fixture.executor.availableBudget(1n)).to.equal(134_000_000n);

    await expect(
      fixture.executor
        .connect(fixture.requestCreator)
        .createDisbursementRequest(
          1n,
          fixture.beneficiary.address,
          50_000_001n,
          'ipfs://after-emergency',
          0,
          ''
        )
    )
      .to.be.revertedWithCustomError(
        fixture.executor,
        'MaxWithdrawalExceeded'
      )
      .withArgs(50_000_001n, 50_000_000n);

    await fixture.executor
      .connect(fixture.requestCreator)
      .createDisbursementRequest(
        1n,
        fixture.beneficiary.address,
        50_000_000n,
        'ipfs://after-emergency',
        0,
        ''
      );
    expect(await fixture.executor.availableBudget(1n)).to.equal(84_000_000n);
  });

  it('khóa ngay sau khoản ứng và cho gỡ bằng 3/5 khi còn trong 14 ngày', async () => {
    const fixture = await deployDisbursementFixture();
    const emergency = await createAndDrawEmergency(
      fixture,
      10_000_000n
    );
    const emergencySignatures = await buildEmergencySignatures(
      fixture,
      emergency.requestId,
      emergency.request
    );
    await fixture.vault.approveEmergency(
      emergency.requestId,
      emergencySignatures.chairSignature,
      emergencySignatures.memberSignature,
      emergencySignatures.regulatorySignature
    );
    await finalizeApprovedEmergency(fixture, emergency.requestId);
    expect(await fixture.executor.isProjectFrozen(1n)).to.equal(true);
    expect(await fixture.executor.hasOverdueEvidence(1n)).to.equal(false);

    const subjectId = await fixture.executor.evidenceClearSubjectId(1n, 0n);
    const signatures = await signCommitteeDecision(
      fixture,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      {
        kind: DECISION_KIND.Disbursement,
        subjectId,
        approved: true,
        reasonHash: DEFAULT_REASON,
        nonceBase: 500n
      }
    );
    await expect(
      fixture.executor.clearEvidenceLock(
        1n,
        0n,
        DEFAULT_REASON,
        signatures
      )
    )
      .to.emit(fixture.executor, 'EvidenceLockCleared')
      .withArgs(1n, 0n, DEFAULT_REASON, false);
    expect(await fixture.executor.isProjectFrozen(1n)).to.equal(false);
    expect((await fixture.executor.getEvidenceLock(1n, 0n)).cleared).to.equal(
      true
    );
  });

  it('duy trì đúng con trỏ khoá qua hai chu kỳ ứng và hậu kiểm', async () => {
    const fixture = await deployDisbursementFixture();

    for (let cycle = 0; cycle < 2; cycle += 1) {
      const lockId = BigInt(cycle);
      const emergency = await createAndDrawEmergency(
        fixture,
        10_000_000n,
        fixture.ethers.id(`EVIDENCE-CYCLE-${cycle}`)
      );
      const emergencySignatures = await buildEmergencySignatures(
        fixture,
        emergency.requestId,
        emergency.request,
        BigInt(40_000 + cycle * 100)
      );
      await fixture.vault.approveEmergency(
        emergency.requestId,
        emergencySignatures.chairSignature,
        emergencySignatures.memberSignature,
        emergencySignatures.regulatorySignature
      );
      await finalizeApprovedEmergency(
        fixture,
        emergency.requestId,
        BigInt(cycle + 1)
      );
      expect(await fixture.executor.evidenceLockCount(1n)).to.equal(
        lockId + 1n
      );
      expect(await fixture.executor.isProjectFrozen(1n)).to.equal(true);

      const subjectId = await fixture.executor.evidenceClearSubjectId(
        1n,
        lockId
      );
      const clearSignatures = await signCommitteeDecision(
        fixture,
        [fixture.chair, fixture.members[0], fixture.members[1]],
        {
          kind: DECISION_KIND.Disbursement,
          subjectId,
          approved: true,
          reasonHash: DEFAULT_REASON,
          nonceBase: BigInt(41_000 + cycle * 100)
        }
      );
      await fixture.executor.clearEvidenceLock(
        1n,
        lockId,
        DEFAULT_REASON,
        clearSignatures
      );
      expect(await fixture.executor.isProjectFrozen(1n)).to.equal(false);
      expect(
        (await fixture.executor.getEvidenceLock(1n, lockId)).cleared
      ).to.equal(true);
    }

    expect(await fixture.executor.emergencyAdvanceCount(1n)).to.equal(2n);
  });

  it('tự báo quá hạn không cần giao dịch và bắt buộc đủ 5/5 để gỡ', async () => {
    const fixture = await deployDisbursementFixture();
    const emergency = await createAndDrawEmergency(
      fixture,
      10_000_000n
    );
    const emergencySignatures = await buildEmergencySignatures(
      fixture,
      emergency.requestId,
      emergency.request
    );
    await fixture.vault.approveEmergency(
      emergency.requestId,
      emergencySignatures.chairSignature,
      emergencySignatures.memberSignature,
      emergencySignatures.regulatorySignature
    );
    await finalizeApprovedEmergency(fixture, emergency.requestId);
    await fixture.ethers.provider.send('evm_increaseTime', [14 * 24 * 60 * 60 + 1]);
    await fixture.ethers.provider.send('evm_mine', []);
    expect(await fixture.executor.hasOverdueEvidence(1n)).to.equal(true);

    const subjectId = await fixture.executor.evidenceClearSubjectId(1n, 0n);
    const threeSignatures = await signCommitteeDecision(
      fixture,
      [fixture.chair, fixture.members[0], fixture.members[1]],
      {
        kind: DECISION_KIND.Arbitration,
        subjectId,
        approved: true,
        reasonHash: DEFAULT_REASON,
        nonceBase: 700n
      }
    );
    await expect(
      fixture.executor.clearEvidenceLock(
        1n,
        0n,
        DEFAULT_REASON,
        threeSignatures
      )
    ).to.be.revertedWithCustomError(
      fixture.executor,
      'ArbitrationRequiresUnanimity'
    );

    const fiveSignatures = await signCommitteeDecision(
      fixture,
      [fixture.chair, ...fixture.members],
      {
        kind: DECISION_KIND.Arbitration,
        subjectId,
        approved: true,
        reasonHash: DEFAULT_REASON,
        nonceBase: 800n
      }
    );
    await fixture.executor.clearEvidenceLock(
      1n,
      0n,
      DEFAULT_REASON,
      fiveSignatures
    );
    expect(await fixture.executor.isProjectFrozen(1n)).to.equal(false);
  });
});
