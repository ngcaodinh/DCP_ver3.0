// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ICommitteeGovernance} from "./ICommitteeGovernance.sol";

/** @notice Giao diện tối thiểu để Vault chuyển khoản ứng sang sổ chi duy nhất của Executor. */
interface IDisbursementExecutorEmergency {
    /** @notice Trả Governance bất biến mà Executor đang sử dụng. */
    function committeeGovernance() external view returns (ICommitteeGovernance);

    /** @notice Cho biết dự án đang bị khóa bởi phán quyết hoặc chứng từ chưa được duyệt. */
    function isProjectFrozen(uint256 projectId) external view returns (bool);

    /** @notice Giữ chỗ ngân sách dự án trong lúc chờ kết quả PayOS. */
    function reserveEmergencyAdvance(
        uint256 requestId,
        uint256 projectId,
        uint256 amount,
        bytes32 vendorRef
    ) external;

    /** @notice Ghi sổ và burn khoản ứng sau khi PayOS thành công. */
    function finalizeEmergencyAdvance(
        uint256 requestId,
        uint256 projectId,
        uint256 amount,
        bytes32 vendorRef,
        uint256 transactionId
    ) external;

    /** @notice Giải phóng ngân sách đã giữ chỗ sau quyết định hủy hợp lệ. */
    function releaseEmergencyAdvance(
        uint256 requestId,
        uint256 projectId,
        uint256 amount,
        bytes32 vendorRef
    ) external;
}

/**
 * @title EmergencyReserveVault
 * @notice Quản lý hạn mức bắc cầu bằng ba chữ ký độc lập và bốc ngẫu nhiên một Ủy viên.
 * @dev Vault không giữ DISBURSEMENT_ROLE và không chạm DCT; Executor là nơi duy nhất ghi chi.
 */
contract EmergencyReserveVault is
    AccessControl,
    Pausable,
    ReentrancyGuard,
    EIP712
{
    /// @notice Số block phải chờ để block producer hiện tại không biết trước seed bốc thăm.
    uint256 public constant MEMBER_DRAW_DELAY_BLOCKS = 30;

    /// @notice Số block lịch sử tối đa mà opcode BLOCKHASH có thể đọc.
    uint256 public constant BLOCKHASH_WINDOW = 256;

    /// @notice Trần cứng số lần tạo lại drawBlock để ngăn nghiền randomness vô hạn.
    uint8 public constant MAX_DRAW_RESCHEDULES = 2;

    /// @notice Thời gian tối đa chờ Thành viên được bốc phản hồi trước khi được phép bốc lại.
    uint256 public immutable MEMBER_RESPONSE_TIMEOUT;

    /// @notice Chặn timeout quá ngắn làm người vận hành có thể nghiền kết quả bốc thăm.
    uint256 public constant MIN_MEMBER_RESPONSE_TIMEOUT = 1 minutes;

    /// @notice Chặn cấu hình vượt cửa sổ vận hành cứu trợ 2–4 giờ của plan.
    uint256 public constant MAX_MEMBER_RESPONSE_TIMEOUT = 4 hours;

    bytes32 public constant REQUEST_CREATOR_ROLE =
        keccak256("REQUEST_CREATOR_ROLE");
    bytes32 public constant REGULATORY_APPROVER_ROLE =
        keccak256("REGULATORY_APPROVER_ROLE");
    bytes32 public constant DAO_FUNDER_ROLE = keccak256("DAO_FUNDER_ROLE");
    bytes32 public constant FINALIZER_ROLE = keccak256("FINALIZER_ROLE");
    bytes32 private constant _EMERGENCY_APPROVAL_TYPEHASH = keccak256(
        "EmergencyApproval(uint256 requestId,uint256 projectId,uint256 amount,bytes32 vendorRef,address drawnMember,uint64 committeeEpoch,uint256 nonce,uint256 deadline)"
    );
    bytes32 private constant _EMERGENCY_CANCELLATION_TYPEHASH = keccak256(
        "EmergencyCancellation(uint256 requestId,uint256 projectId,uint256 amount,bytes32 vendorRef,address drawnMember,uint64 committeeEpoch,bytes32 reasonHash,uint256 nonce,uint256 deadline)"
    );
    bytes32 private constant _EMERGENCY_RECOVERY_TYPEHASH = keccak256(
        "EmergencyRecovery(uint256 requestId,uint256 projectId,uint256 amount,bytes32 vendorRef,address drawnMember,uint64 approvalCommitteeEpoch,uint64 recoveryCommitteeEpoch,bytes32 reasonHash,uint256 nonce,uint256 deadline)"
    );

    /// @notice Chữ ký EIP-712 kèm nonce bitmap không tuần tự.
    struct Signature {
        address signer;
        uint256 nonce;
        uint256 deadline;
        bytes signature;
    }

    /**
     * @notice Hồ sơ tạm ứng cam kết trước block bốc thăm và roster đủ năm ghế.
     * @dev Các trường nhỏ được xếp cùng address để giảm số storage slot của mỗi hồ sơ.
     */
    struct EmergencyRequest {
        uint256 projectId;
        uint256 amount;
        bytes32 vendorRef;
        bytes32 memberRosterHash;
        bytes32 approvalSignersHash;
        address drawnMember;
        uint64 committeeEpoch;
        uint8 rescheduleCount;
        bool executed;
        bool expired;
        bool exists;
        bool approved;
        uint64 drawBlock;
        uint64 memberResponseDeadline;
    }

    ICommitteeGovernance public immutable committeeGovernance;
    address public immutable disbursementExecutor;
    uint256 public vaultBalance;
    /// @notice Thanh khoản đã dành cho các khoản được duyệt nhưng PayOS chưa chốt.
    uint256 public reservedVaultBalance;

    mapping(address signer => mapping(uint248 wordPosition => uint256 bitmap))
        public nonceBitmap;
    mapping(bytes32 memo => bool isProcessed) public processedFundingMemo;
    mapping(bytes32 vendorRef => bool isProcessed)
        public processedVendorReference;

    /// @dev Bắt đầu ở 1 để lần tăng đầu tiên là SSTORE khác-zero sang khác-zero.
    uint256 private _nextRequestId = 1;
    mapping(uint256 requestId => EmergencyRequest request) private _requests;
    mapping(uint256 projectId => uint256 requestId)
        private _activeRequestByProject;
    /// @dev Đếm holder regulatory hiện tại để không thể làm mất điểm kiểm soát độc lập cuối cùng.
    uint256 private _regulatoryApproverCount;

    error InvalidAddress();
    error InvalidAmount();
    error InvalidProjectId();
    error InvalidReference();
    error RequestNotFound();
    error RequestAlreadyExecuted();
    error RequestAlreadyApproved();
    error RequestNotApproved();
    error RequestExpired();
    error MemberAlreadyDrawn();
    error MemberNotDrawn();
    error DrawTooEarly();
    error DrawExpired();
    error DrawRecoveryUnavailable();
    error DrawRescheduleLimitReached();
    error DrawRescheduleLimitNotReached();
    error ValueTooLarge();
    error InvalidCommitteeComposition();
    error CommitteeRosterChanged();
    error GovernancePaused();
    error InvalidChairSigner();
    error InvalidDrawnMemberSigner();
    error InvalidRegulatorySigner();
    error DuplicateSigner();
    error InvalidSignature();
    error SignatureExpired();
    error NonceAlreadyUsed();
    error InsufficientVaultLiquidity();
    error FundingMemoAlreadyProcessed();
    error DuplicateProjectPending();
    error VendorReferenceAlreadyUsed();
    error ProjectIsFrozen();
    error InvalidTransactionId();
    error InvalidCancellationReason();
    error InvalidCancellationSigners();
    error MemberResponseExpired();
    error RecoveryRequiresUnanimity();
    error InvalidMemberResponseTimeout();
    error LastRegulatoryApproverCannotBeRemoved();

    event VaultFunded(
        address indexed funder,
        uint256 amount,
        bytes32 indexed memo,
        uint256 newBalance
    );
    event EmergencyRequestCreated(
        uint256 indexed requestId,
        uint256 indexed projectId,
        uint256 amount,
        bytes32 indexed vendorRef,
        uint256 drawBlock,
        uint64 committeeEpoch,
        bytes32 memberRosterHash
    );
    event MemberDrawn(
        uint256 indexed requestId,
        uint256 indexed drawBlock,
        bytes32 seed,
        uint256 memberIndex,
        address indexed drawnMember
    );
    event DrawRescheduled(
        uint256 indexed requestId,
        uint256 previousDrawBlock,
        uint256 newDrawBlock,
        uint64 committeeEpoch,
        bytes32 memberRosterHash,
        uint8 rescheduleCount
    );
    event EmergencyRequestExpired(
        uint256 indexed requestId,
        uint256 indexed projectId,
        bytes32 indexed vendorRef
    );
    event EmergencyApproved(
        uint256 indexed requestId,
        uint256 indexed projectId,
        uint256 amount,
        bytes32 indexed vendorRef,
        address chair,
        address drawnMember,
        address regulatoryApprover
    );
    event EmergencyFinalized(
        uint256 indexed requestId,
        uint256 indexed projectId,
        uint256 amount,
        bytes32 indexed vendorRef,
        uint256 transactionId
    );
    event EmergencyCancelled(
        uint256 indexed requestId,
        uint256 indexed projectId,
        bytes32 indexed vendorRef,
        bytes32 reasonHash
    );
    event EmergencyRecovered(
        uint256 indexed requestId,
        uint256 indexed projectId,
        bytes32 indexed vendorRef,
        bytes32 reasonHash,
        uint64 committeeEpoch,
        address regulatoryApprover
    );

    /**
     * @notice Liên kết Governance, Executor và cấp các vai trò vận hành độc lập.
     * @dev Cố ý non-payable vì Vault không nhận native token; constructor fail nếu roster chưa sẵn sàng.
     * @param memberResponseTimeoutSeconds Thời gian phản hồi phải được chủ dự án chốt rõ khi deploy.
     */
    constructor(
        address committeeGovernanceAddress,
        address disbursementExecutorAddress,
        address adminAddress,
        address requestCreatorAddress,
        address daoFunderAddress,
        address regulatoryApproverAddress,
        address finalizerAddress,
        uint256 memberResponseTimeoutSeconds
    ) EIP712("EmergencyReserveVault", "1") {
        if (
            committeeGovernanceAddress == address(0) ||
            disbursementExecutorAddress == address(0) ||
            adminAddress == address(0) ||
            requestCreatorAddress == address(0) ||
            daoFunderAddress == address(0) ||
            regulatoryApproverAddress == address(0) ||
            finalizerAddress == address(0)
        ) revert InvalidAddress();
        if (
            memberResponseTimeoutSeconds < MIN_MEMBER_RESPONSE_TIMEOUT ||
            memberResponseTimeoutSeconds > MAX_MEMBER_RESPONSE_TIMEOUT
        ) revert InvalidMemberResponseTimeout();
        if (
            committeeGovernanceAddress.code.length == 0 ||
            disbursementExecutorAddress.code.length == 0
        ) revert InvalidAddress();

        ICommitteeGovernance governance = ICommitteeGovernance(
            committeeGovernanceAddress
        );
        _readCommitteeSnapshot(governance);
        if (
            address(
                IDisbursementExecutorEmergency(disbursementExecutorAddress)
                    .committeeGovernance()
            ) != committeeGovernanceAddress
        ) revert InvalidAddress();
        if (
            governance.seatOf(regulatoryApproverAddress) !=
            ICommitteeGovernance.SeatRole.None
        ) revert InvalidRegulatorySigner();
        if (
            regulatoryApproverAddress == adminAddress ||
            regulatoryApproverAddress == requestCreatorAddress ||
            regulatoryApproverAddress == daoFunderAddress ||
            regulatoryApproverAddress == finalizerAddress
        ) revert InvalidRegulatorySigner();

        committeeGovernance = governance;
        disbursementExecutor = disbursementExecutorAddress;
        MEMBER_RESPONSE_TIMEOUT = memberResponseTimeoutSeconds;
        // Vai giám sát tự quản trị việc luân chuyển khóa để admin vận hành không thể tự cấp chữ ký thứ ba.
        _setRoleAdmin(
            REGULATORY_APPROVER_ROLE,
            REGULATORY_APPROVER_ROLE
        );
        // Các địa chỉ constructor đã được kiểm tra đầy đủ; gọi thẳng primitive cha để tránh đọc role lặp khi deploy.
        super._grantRole(DEFAULT_ADMIN_ROLE, adminAddress);
        super._grantRole(REQUEST_CREATOR_ROLE, requestCreatorAddress);
        super._grantRole(DAO_FUNDER_ROLE, daoFunderAddress);
        super._grantRole(REGULATORY_APPROVER_ROLE, regulatoryApproverAddress);
        _regulatoryApproverCount = 1;
        super._grantRole(FINALIZER_ROLE, finalizerAddress);
    }

    /** @notice Ghi tăng hạn mức bắc cầu do DAO nạp từ kho tiền thật dùng chung. */
    function fundVault(
        uint256 amount,
        bytes32 memo
    ) external onlyRole(DAO_FUNDER_ROLE) {
        if (amount == 0) revert InvalidAmount();
        if (memo == bytes32(0)) revert InvalidReference();
        if (processedFundingMemo[memo]) revert FundingMemoAlreadyProcessed();

        processedFundingMemo[memo] = true;
        uint256 newBalance = vaultBalance + amount;
        vaultBalance = newBalance;
        emit VaultFunded(msg.sender, amount, memo, newBalance);
    }

    /**
     * @notice Tạo hồ sơ và cam kết block tương lai cùng roster trước khi biết seed.
     * @return requestId Mã hồ sơ tăng dần từ một.
     */
    function createEmergencyRequest(
        uint256 projectId,
        uint256 amount,
        bytes32 vendorRef
    )
        external
        onlyRole(REQUEST_CREATOR_ROLE)
        whenNotPaused
        returns (uint256 requestId)
    {
        if (projectId == 0) revert InvalidProjectId();
        if (amount == 0) revert InvalidAmount();
        if (vendorRef == bytes32(0)) revert InvalidReference();
        if (committeeGovernance.paused()) revert GovernancePaused();
        if (processedVendorReference[vendorRef]) {
            revert VendorReferenceAlreadyUsed();
        }
        if (_activeRequestByProject[projectId] != 0) {
            revert DuplicateProjectPending();
        }
        if (
            IDisbursementExecutorEmergency(disbursementExecutor)
                .isProjectFrozen(projectId)
        ) revert ProjectIsFrozen();

        (, bytes32 rosterHash, uint64 epoch) = _readCommitteeSnapshot(
            committeeGovernance
        );
        uint64 drawBlock = _toUint64(
            block.number + MEMBER_DRAW_DELAY_BLOCKS
        );
        requestId = _nextRequestId;
        unchecked {
            _nextRequestId = requestId + 1;
        }

        EmergencyRequest storage request = _requests[requestId];
        request.projectId = projectId;
        request.amount = amount;
        request.vendorRef = vendorRef;
        request.memberRosterHash = rosterHash;
        request.committeeEpoch = epoch;
        request.drawBlock = drawBlock;
        request.exists = true;
        processedVendorReference[vendorRef] = true;
        _activeRequestByProject[projectId] = requestId;

        emit EmergencyRequestCreated(
            requestId,
            projectId,
            amount,
            vendorRef,
            drawBlock,
            epoch,
            rosterHash
        );
    }

    /**
     * @notice Chốt đúng một Thành viên từ blockhash tương lai đã cam kết.
     * @dev Bất kỳ relayer nào cũng gọi được; kết quả không phụ thuộc msg.sender hay timestamp.
     */
    function drawMember(uint256 requestId) external whenNotPaused {
        EmergencyRequest storage request = _getOpenRequest(requestId);
        if (request.drawnMember != address(0)) revert MemberAlreadyDrawn();
        if (committeeGovernance.paused()) revert GovernancePaused();

        uint256 drawBlock = request.drawBlock;
        if (block.number <= drawBlock) revert DrawTooEarly();
        if (block.number > drawBlock + BLOCKHASH_WINDOW) revert DrawExpired();

        (
            address[4] memory members,
            bytes32 rosterHash,
            uint64 epoch
        ) = _readCommitteeSnapshot(committeeGovernance);
        if (
            epoch != request.committeeEpoch ||
            rosterHash != request.memberRosterHash
        ) revert CommitteeRosterChanged();

        bytes32 committedBlockHash = blockhash(drawBlock);
        if (committedBlockHash == bytes32(0)) revert DrawExpired();
        // Thêm request và địa chỉ Vault để các hồ sơ cùng drawBlock không bị bốc cùng một người.
        bytes32 seed = keccak256(
            abi.encode(committedBlockHash, requestId, address(this))
        );
        uint256 memberIndex = uint256(seed) & 3;
        address selectedMember = members[memberIndex];
        request.drawnMember = selectedMember;
        request.memberResponseDeadline = _toUint64(
            block.timestamp + MEMBER_RESPONSE_TIMEOUT
        );
        emit MemberDrawn(
            requestId,
            drawBlock,
            seed,
            memberIndex,
            selectedMember
        );
    }

    /**
     * @notice Tạo lại drawBlock khi blockhash hết hạn, roster đổi hoặc Thành viên quá hạn phản hồi.
     * @dev Permissionless sau khi điều kiện recovery đã xảy ra; block tương lai vẫn chưa biết hash và trần hai lần ngăn nghiền randomness vô hạn.
     */
    function rescheduleDraw(
        uint256 requestId
    ) external whenNotPaused {
        EmergencyRequest storage request = _getOpenRequest(requestId);
        uint8 currentCount = request.rescheduleCount;
        if (currentCount >= MAX_DRAW_RESCHEDULES) {
            revert DrawRescheduleLimitReached();
        }
        if (committeeGovernance.paused()) revert GovernancePaused();

        (, bytes32 currentRosterHash, uint64 currentEpoch) =
            _readCommitteeSnapshot(committeeGovernance);
        if (
            !_isDrawRecoveryAvailable(
                request,
                currentRosterHash,
                currentEpoch
            )
        ) {
            revert DrawRecoveryUnavailable();
        }

        uint256 previousDrawBlock = request.drawBlock;
        uint64 newDrawBlock = _toUint64(
            block.number + MEMBER_DRAW_DELAY_BLOCKS
        );
        unchecked {
            ++currentCount;
        }
        request.memberRosterHash = currentRosterHash;
        request.committeeEpoch = currentEpoch;
        request.drawBlock = newDrawBlock;
        request.rescheduleCount = currentCount;
        delete request.drawnMember;
        delete request.memberResponseDeadline;

        emit DrawRescheduled(
            requestId,
            previousDrawBlock,
            newDrawBlock,
            currentEpoch,
            currentRosterHash,
            currentCount
        );
    }

    /**
     * @notice Đóng hồ sơ bị kẹt sau khi đã dùng hết số lần phục hồi hợp lệ.
     * @dev Permissionless để request creator bị mất quyền không thể khóa dự án vĩnh viễn; vendor reference vẫn bị khóa chống phát lại nghiệp vụ.
     */
    function expireEmergencyRequest(
        uint256 requestId
    ) external {
        EmergencyRequest storage request = _getOpenRequest(requestId);
        if (request.rescheduleCount < MAX_DRAW_RESCHEDULES) {
            revert DrawRescheduleLimitNotReached();
        }

        (, bytes32 currentRosterHash, uint64 currentEpoch) =
            _readCommitteeSnapshot(committeeGovernance);
        if (
            !_isDrawRecoveryAvailable(
                request,
                currentRosterHash,
                currentEpoch
            )
        ) {
            revert DrawRecoveryUnavailable();
        }

        uint256 projectId = request.projectId;
        request.expired = true;
        delete _activeRequestByProject[projectId];
        emit EmergencyRequestExpired(
            requestId,
            projectId,
            request.vendorRef
        );
    }

    /**
     * @notice Duyệt khoản ứng bằng Chủ tịch, đúng Ủy viên được bốc và ví giám sát độc lập.
     * @dev Relayer không cần role; nonce và state tự rollback nếu Executor từ chối giữ chỗ.
     */
    function approveEmergency(
        uint256 requestId,
        Signature calldata chairSignature,
        Signature calldata drawnMemberSignature,
        Signature calldata regulatorySignature
    ) external whenNotPaused nonReentrant {
        EmergencyRequest storage request = _getOpenRequest(requestId);
        address drawnMember = request.drawnMember;
        if (drawnMember == address(0)) revert MemberNotDrawn();
        if (block.timestamp > request.memberResponseDeadline) {
            revert MemberResponseExpired();
        }
        if (committeeGovernance.paused()) revert GovernancePaused();

        uint64 committeeEpoch = request.committeeEpoch;
        if (committeeGovernance.committeeEpoch() != committeeEpoch) {
            revert CommitteeRosterChanged();
        }
        uint256 amount = request.amount;
        uint256 reservedBalance = reservedVaultBalance;
        if (amount > vaultBalance - reservedBalance) {
            revert InsufficientVaultLiquidity();
        }
        uint256 projectId = request.projectId;
        bytes32 vendorRef = request.vendorRef;

        address chairSigner = chairSignature.signer;
        address memberSigner = drawnMemberSignature.signer;
        address regulatorySigner = regulatorySignature.signer;
        _validateSignerRoles(
            drawnMember,
            chairSigner,
            memberSigner,
            regulatorySigner
        );

        bytes32 domainSeparator = _domainSeparatorV4();
        bytes32[9] memory approvalWords;
        approvalWords[0] = _EMERGENCY_APPROVAL_TYPEHASH;
        approvalWords[1] = bytes32(requestId);
        approvalWords[2] = bytes32(projectId);
        approvalWords[3] = bytes32(amount);
        approvalWords[4] = vendorRef;
        approvalWords[5] = bytes32(uint256(uint160(drawnMember)));
        approvalWords[6] = bytes32(uint256(committeeEpoch));
        _verifyAndConsumeSignature(
            approvalWords,
            domainSeparator,
            chairSignature
        );
        _verifyAndConsumeSignature(
            approvalWords,
            domainSeparator,
            drawnMemberSignature
        );
        _verifyAndConsumeSignature(
            approvalWords,
            domainSeparator,
            regulatorySignature
        );

        request.approved = true;
        request.approvalSignersHash = keccak256(
            abi.encode(chairSigner, memberSigner, regulatorySigner)
        );
        reservedVaultBalance = reservedBalance + amount;
        IDisbursementExecutorEmergency(disbursementExecutor)
            .reserveEmergencyAdvance(
                requestId,
                projectId,
                amount,
                vendorRef
            );

        emit EmergencyApproved(
            requestId,
            projectId,
            amount,
            vendorRef,
            chairSigner,
            memberSigner,
            regulatorySigner
        );
    }

    /**
     * @notice Chốt hồ sơ sau khi finalizer đã xác nhận PayOS chuyển tiền thành công.
     * @dev Finalizer không thể tự tạo khoản chi; hàm chỉ hoàn tất hồ sơ đã có đủ ba chữ ký.
     */
    function finalizeEmergencyRequest(
        uint256 requestId,
        uint256 transactionId
    )
        external
        onlyRole(FINALIZER_ROLE)
        whenNotPaused
        nonReentrant
    {
        if (transactionId == 0) revert InvalidTransactionId();
        EmergencyRequest storage request = _requests[requestId];
        if (!request.exists) revert RequestNotFound();
        if (request.executed) revert RequestAlreadyExecuted();
        if (request.expired) revert RequestExpired();
        if (!request.approved) revert RequestNotApproved();
        // Finalize là điểm ghi chi cuối cùng; phải dừng khi Governance pause để circuit breaker có hiệu lực xuyên lớp.
        if (committeeGovernance.paused()) revert GovernancePaused();

        uint256 projectId = request.projectId;
        uint256 amount = request.amount;
        bytes32 vendorRef = request.vendorRef;
        request.executed = true;
        delete request.approved;
        delete _activeRequestByProject[projectId];
        reservedVaultBalance = reservedVaultBalance - amount;

        IDisbursementExecutorEmergency(disbursementExecutor)
            .finalizeEmergencyAdvance(
                requestId,
                projectId,
                amount,
                vendorRef,
                transactionId
            );
        emit EmergencyFinalized(
            requestId,
            projectId,
            amount,
            vendorRef,
            transactionId
        );
    }

    /**
     * @notice Hủy khoản đã duyệt khi PayOS thất bại vĩnh viễn bằng ba chữ ký mới của chính các bên đã duyệt.
     * @dev Chỉ finalizer đối soát được gửi giao dịch; hủy vẫn hoạt động khi Governance, Vault hoặc Executor đang pause.
     */
    function cancelApprovedEmergency(
        uint256 requestId,
        bytes32 reasonHash,
        Signature calldata chairSignature,
        Signature calldata drawnMemberSignature,
        Signature calldata regulatorySignature
    ) external onlyRole(FINALIZER_ROLE) nonReentrant {
        if (reasonHash == bytes32(0)) revert InvalidCancellationReason();
        EmergencyRequest storage request = _requests[requestId];
        if (!request.exists) revert RequestNotFound();
        if (request.executed) revert RequestAlreadyExecuted();
        if (request.expired) revert RequestExpired();
        if (!request.approved) revert RequestNotApproved();

        address chairSigner = chairSignature.signer;
        address memberSigner = drawnMemberSignature.signer;
        address regulatorySigner = regulatorySignature.signer;
        if (
            keccak256(
                abi.encode(chairSigner, memberSigner, regulatorySigner)
            ) != request.approvalSignersHash
        ) revert InvalidCancellationSigners();

        bytes32 domainSeparator = _domainSeparatorV4();
        bytes32[10] memory cancellationWords;
        cancellationWords[0] = _EMERGENCY_CANCELLATION_TYPEHASH;
        cancellationWords[1] = bytes32(requestId);
        cancellationWords[2] = bytes32(request.projectId);
        cancellationWords[3] = bytes32(request.amount);
        cancellationWords[4] = request.vendorRef;
        cancellationWords[5] = bytes32(
            uint256(uint160(request.drawnMember))
        );
        cancellationWords[6] = bytes32(uint256(request.committeeEpoch));
        cancellationWords[7] = reasonHash;
        _verifyAndConsumeCancellationSignature(
            cancellationWords,
            domainSeparator,
            chairSignature
        );
        _verifyAndConsumeCancellationSignature(
            cancellationWords,
            domainSeparator,
            drawnMemberSignature
        );
        _verifyAndConsumeCancellationSignature(
            cancellationWords,
            domainSeparator,
            regulatorySignature
        );

        _releaseApprovedEmergency(requestId, request, reasonHash);
    }

    /**
     * @notice Khôi phục khoản đã duyệt khi signer cũ mất khả dụng bằng đủ 5/5 roster hiện tại và regulatory hiện tại.
     * @dev Chỉ finalizer đối soát được gửi; đường này không burn token, không bị Vault/Executor pause chặn nhưng bị khóa khi Governance pause.
     */
    function recoverApprovedEmergency(
        uint256 requestId,
        bytes32 reasonHash,
        Signature[] calldata committeeSignatures,
        Signature calldata regulatorySignature
    ) external onlyRole(FINALIZER_ROLE) nonReentrant {
        if (reasonHash == bytes32(0)) revert InvalidCancellationReason();
        EmergencyRequest storage request = _requests[requestId];
        if (!request.exists) revert RequestNotFound();
        if (request.executed) revert RequestAlreadyExecuted();
        if (request.expired) revert RequestExpired();
        if (!request.approved) revert RequestNotApproved();
        if (committeeGovernance.paused()) revert GovernancePaused();
        if (committeeSignatures.length != 5) {
            revert RecoveryRequiresUnanimity();
        }

        (, , uint64 recoveryCommitteeEpoch) = _readCommitteeSnapshot(
            committeeGovernance
        );
        address regulatorySigner = regulatorySignature.signer;
        if (
            !hasRole(REGULATORY_APPROVER_ROLE, regulatorySigner) ||
            committeeGovernance.seatOf(regulatorySigner) !=
            ICommitteeGovernance.SeatRole.None
        ) revert InvalidRegulatorySigner();

        bytes32 domainSeparator = _domainSeparatorV4();
        bytes32[11] memory recoveryWords;
        recoveryWords[0] = _EMERGENCY_RECOVERY_TYPEHASH;
        recoveryWords[1] = bytes32(requestId);
        recoveryWords[2] = bytes32(request.projectId);
        recoveryWords[3] = bytes32(request.amount);
        recoveryWords[4] = request.vendorRef;
        recoveryWords[5] = bytes32(uint256(uint160(request.drawnMember)));
        recoveryWords[6] = bytes32(uint256(request.committeeEpoch));
        recoveryWords[7] = bytes32(uint256(recoveryCommitteeEpoch));
        recoveryWords[8] = reasonHash;

        for (uint256 i; i < 5; ) {
            Signature calldata submittedSignature = committeeSignatures[i];
            address signer = submittedSignature.signer;
            if (
                committeeGovernance.seatOf(signer) ==
                ICommitteeGovernance.SeatRole.None
            ) revert RecoveryRequiresUnanimity();
            for (uint256 j; j < i; ) {
                if (committeeSignatures[j].signer == signer) {
                    revert DuplicateSigner();
                }
                unchecked {
                    ++j;
                }
            }
            _verifyAndConsumeRecoverySignature(
                recoveryWords,
                domainSeparator,
                submittedSignature
            );
            unchecked {
                ++i;
            }
        }
        _verifyAndConsumeRecoverySignature(
            recoveryWords,
            domainSeparator,
            regulatorySignature
        );

        // ERC-1271 là external call; xác nhận lại toàn bộ nguồn quyền trước khi giải phóng reservation.
        if (committeeGovernance.paused()) revert GovernancePaused();
        if (
            committeeGovernance.committeeEpoch() != recoveryCommitteeEpoch
        ) revert CommitteeRosterChanged();
        if (
            !hasRole(REGULATORY_APPROVER_ROLE, regulatorySigner) ||
            committeeGovernance.seatOf(regulatorySigner) !=
            ICommitteeGovernance.SeatRole.None
        ) revert InvalidRegulatorySigner();

        uint256 projectId = request.projectId;
        bytes32 vendorRef = request.vendorRef;
        _releaseApprovedEmergency(requestId, request, reasonHash);
        emit EmergencyRecovered(
            requestId,
            projectId,
            vendorRef,
            reasonHash,
            recoveryCommitteeEpoch,
            regulatorySigner
        );
    }

    /** @notice Trả hồ sơ ứng khẩn cấp theo requestId. */
    function getRequest(
        uint256 requestId
    ) external view returns (EmergencyRequest memory request) {
        request = _requests[requestId];
    }

    /** @notice Trả thanh khoản Vault chưa bị các hồ sơ đã duyệt giữ chỗ. */
    function availableVaultLiquidity() external view returns (uint256) {
        return vaultBalance - reservedVaultBalance;
    }

    /** @notice Tạm dừng riêng Vault khi phát hiện rủi ro trong Luồng 2. */
    function pauseContract() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _pause();
    }

    /** @notice Mở lại Vault sau khi rủi ro Luồng 2 đã được xử lý. */
    function unpauseContract() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    /**
     * @notice Duy trì bất biến regulatory không đồng thời nắm vai vận hành hoặc ghế Ủy ban.
     * @dev Áp dụng cả lúc khởi tạo lẫn mọi lần AccessControl cấp role về sau.
     */
    function _grantRole(
        bytes32 role,
        address account
    ) internal override returns (bool) {
        if (account == address(0)) revert InvalidAddress();
        if (role == REGULATORY_APPROVER_ROLE) {
            if (
                hasRole(DEFAULT_ADMIN_ROLE, account) ||
                hasRole(REQUEST_CREATOR_ROLE, account) ||
                hasRole(DAO_FUNDER_ROLE, account) ||
                hasRole(FINALIZER_ROLE, account) ||
                committeeGovernance.seatOf(account) !=
                ICommitteeGovernance.SeatRole.None
            ) revert InvalidRegulatorySigner();
        } else if (
            _isOperationalRole(role) &&
            hasRole(REGULATORY_APPROVER_ROLE, account)
        ) {
            revert InvalidRegulatorySigner();
        }
        bool granted = super._grantRole(role, account);
        if (role == REGULATORY_APPROVER_ROLE && granted) {
            unchecked {
                ++_regulatoryApproverCount;
            }
        }
        return granted;
    }

    /** @notice Giữ lại ít nhất một regulatory để không khóa vĩnh viễn mọi emergency request mới.
     * @dev Áp dụng đồng thời cho revokeRole và renounceRole của AccessControl.
     */
    function _revokeRole(
        bytes32 role,
        address account
    ) internal override returns (bool) {
        if (
            role == REGULATORY_APPROVER_ROLE &&
            hasRole(REGULATORY_APPROVER_ROLE, account)
        ) {
            if (_regulatoryApproverCount <= 1) {
                revert LastRegulatoryApproverCannotBeRemoved();
            }
            bool revoked = super._revokeRole(role, account);
            if (revoked) {
                unchecked {
                    --_regulatoryApproverCount;
                }
            }
            return revoked;
        }
        return super._revokeRole(role, account);
    }

    /** @notice Cho biết role có tạo xung đột quyền hạn với vai giám sát độc lập hay không. */
    function _isOperationalRole(bytes32 role) private pure returns (bool) {
        return
            role == DEFAULT_ADMIN_ROLE ||
            role == REQUEST_CREATOR_ROLE ||
            role == DAO_FUNDER_ROLE ||
            role == FINALIZER_ROLE;
    }

    /** @notice Trả hồ sơ còn mở bằng storage pointer, không sao chép cả struct vào memory. */
    function _getOpenRequest(
        uint256 requestId
    ) private view returns (EmergencyRequest storage request) {
        request = _requests[requestId];
        if (!request.exists) revert RequestNotFound();
        if (request.executed) revert RequestAlreadyExecuted();
        if (request.expired) revert RequestExpired();
        if (request.approved) revert RequestAlreadyApproved();
    }

    /** @notice Kiểm tra hồ sơ được phép bốc lại hoặc hết hạn do roster, blockhash hay thời gian phản hồi. */
    function _isDrawRecoveryAvailable(
        EmergencyRequest storage request,
        bytes32 currentRosterHash,
        uint64 currentEpoch
    ) private view returns (bool) {
        if (
            currentEpoch != request.committeeEpoch ||
            currentRosterHash != request.memberRosterHash
        ) return true;
        if (request.drawnMember == address(0)) {
            return
                block.number >
                uint256(request.drawBlock) + BLOCKHASH_WINDOW;
        }
        return block.timestamp > request.memberResponseDeadline;
    }

    /** @notice Giải phóng đồng thời hạn mức Vault và ngân sách dự án của hồ sơ đã duyệt. */
    function _releaseApprovedEmergency(
        uint256 requestId,
        EmergencyRequest storage request,
        bytes32 reasonHash
    ) private {
        uint256 projectId = request.projectId;
        uint256 amount = request.amount;
        bytes32 vendorRef = request.vendorRef;
        request.expired = true;
        delete request.approved;
        delete _activeRequestByProject[projectId];
        reservedVaultBalance = reservedVaultBalance - amount;
        IDisbursementExecutorEmergency(disbursementExecutor)
            .releaseEmergencyAdvance(
                requestId,
                projectId,
                amount,
                vendorRef
            );
        emit EmergencyCancelled(
            requestId,
            projectId,
            vendorRef,
            reasonHash
        );
    }

    /** @notice Đọc, kiểm cấu trúc năm ghế và tạo commitment cho đúng bốn Thành viên. */
    function _readCommitteeSnapshot(
        ICommitteeGovernance governance
    )
        private
        view
        returns (
            address[4] memory members,
            bytes32 rosterHash,
            uint64 epoch
        )
    {
        (
            address[5] memory seats,
            ICommitteeGovernance.SeatRole[5] memory roles
        ) = governance.getSeats();
        uint256 memberCount;
        uint256 chairCount;
        for (uint256 i; i < 5; ) {
            address seat = seats[i];
            if (seat == address(0)) revert InvalidCommitteeComposition();
            for (uint256 j; j < i; ) {
                if (seats[j] == seat) revert InvalidCommitteeComposition();
                unchecked {
                    ++j;
                }
            }

            ICommitteeGovernance.SeatRole role = roles[i];
            if (role == ICommitteeGovernance.SeatRole.Member) {
                if (memberCount >= 4) revert InvalidCommitteeComposition();
                members[memberCount] = seat;
                unchecked {
                    ++memberCount;
                }
            } else if (role == ICommitteeGovernance.SeatRole.Chair) {
                if (chairCount != 0) revert InvalidCommitteeComposition();
                unchecked {
                    ++chairCount;
                }
            } else {
                revert InvalidCommitteeComposition();
            }
            unchecked {
                ++i;
            }
        }
        if (memberCount != 4 || chairCount != 1) {
            revert InvalidCommitteeComposition();
        }

        epoch = governance.committeeEpoch();
        if (epoch == 0) revert InvalidCommitteeComposition();
        rosterHash = keccak256(abi.encode(members));
    }

    /** @notice Kiểm ba signer giữ đúng vai trò hiện tại và là ba địa chỉ khác nhau. */
    function _validateSignerRoles(
        address drawnMember,
        address chairSigner,
        address memberSigner,
        address regulatorySigner
    ) private view {
        if (
            chairSigner == memberSigner ||
            chairSigner == regulatorySigner ||
            memberSigner == regulatorySigner
        ) revert DuplicateSigner();
        if (memberSigner != drawnMember) revert InvalidDrawnMemberSigner();
        if (!hasRole(REGULATORY_APPROVER_ROLE, regulatorySigner)) {
            revert InvalidRegulatorySigner();
        }
        if (
            committeeGovernance.seatOf(chairSigner) !=
            ICommitteeGovernance.SeatRole.Chair
        ) revert InvalidChairSigner();
        if (
            committeeGovernance.seatOf(memberSigner) !=
            ICommitteeGovernance.SeatRole.Member
        ) revert InvalidDrawnMemberSigner();
        if (
            committeeGovernance.seatOf(regulatorySigner) !=
            ICommitteeGovernance.SeatRole.None
        ) revert InvalidRegulatorySigner();
    }

    /**
     * @notice Kiểm chữ ký EIP-712 rồi tiêu thụ nonce của signer.
     * @dev Buffer dùng lại bảy trường chung; state nonce tự rollback nếu bước sau thất bại.
     */
    function _verifyAndConsumeSignature(
        bytes32[9] memory approvalWords,
        bytes32 domainSeparator,
        Signature calldata submittedSignature
    ) private {
        uint256 deadline = submittedSignature.deadline;
        if (block.timestamp > deadline) revert SignatureExpired();

        address signer = submittedSignature.signer;
        uint256 nonce = submittedSignature.nonce;
        uint248 wordPosition = uint248(nonce >> 8);
        uint256 nonceBit = uint256(1) << uint8(nonce);
        mapping(uint248 => uint256) storage signerNonceBitmap = nonceBitmap[
            signer
        ];
        uint256 currentBitmap = signerNonceBitmap[wordPosition];
        if ((currentBitmap & nonceBit) != 0) revert NonceAlreadyUsed();
        signerNonceBitmap[wordPosition] = currentBitmap | nonceBit;

        bytes32 structHash;
        assembly ("memory-safe") {
            mstore(add(approvalWords, 0xe0), nonce)
            mstore(add(approvalWords, 0x100), deadline)
            structHash := keccak256(approvalWords, 0x120)
        }
        bytes32 digest = MessageHashUtils.toTypedDataHash(
            domainSeparator,
            structHash
        );
        if (
            !SignatureChecker.isValidSignatureNowCalldata(
                signer,
                digest,
                submittedSignature.signature
            )
        ) revert InvalidSignature();
    }

    /**
     * @notice Kiểm chữ ký EIP-712 hủy khoản ứng rồi tiêu thụ nonce của signer.
     * @dev Type hash hủy có thêm reasonHash nên dùng mười word thay vì chín word của phê duyệt.
     */
    function _verifyAndConsumeCancellationSignature(
        bytes32[10] memory cancellationWords,
        bytes32 domainSeparator,
        Signature calldata submittedSignature
    ) private {
        uint256 deadline = submittedSignature.deadline;
        if (block.timestamp > deadline) revert SignatureExpired();

        address signer = submittedSignature.signer;
        uint256 nonce = submittedSignature.nonce;
        uint248 wordPosition = uint248(nonce >> 8);
        uint256 nonceBit = uint256(1) << uint8(nonce);
        mapping(uint248 => uint256) storage signerNonceBitmap = nonceBitmap[
            signer
        ];
        uint256 currentBitmap = signerNonceBitmap[wordPosition];
        if ((currentBitmap & nonceBit) != 0) revert NonceAlreadyUsed();
        signerNonceBitmap[wordPosition] = currentBitmap | nonceBit;

        bytes32 structHash;
        assembly ("memory-safe") {
            mstore(add(cancellationWords, 0x100), nonce)
            mstore(add(cancellationWords, 0x120), deadline)
            structHash := keccak256(cancellationWords, 0x140)
        }
        bytes32 digest = MessageHashUtils.toTypedDataHash(
            domainSeparator,
            structHash
        );
        if (
            !SignatureChecker.isValidSignatureNowCalldata(
                signer,
                digest,
                submittedSignature.signature
            )
        ) revert InvalidSignature();
    }

    /** @notice Kiểm chữ ký EIP-712 recovery và tiêu thụ nonce dùng chung của signer. */
    function _verifyAndConsumeRecoverySignature(
        bytes32[11] memory recoveryWords,
        bytes32 domainSeparator,
        Signature calldata submittedSignature
    ) private {
        uint256 deadline = submittedSignature.deadline;
        if (block.timestamp > deadline) revert SignatureExpired();

        address signer = submittedSignature.signer;
        uint256 nonce = submittedSignature.nonce;
        uint248 wordPosition = uint248(nonce >> 8);
        uint256 nonceBit = uint256(1) << uint8(nonce);
        mapping(uint248 => uint256) storage signerNonceBitmap = nonceBitmap[
            signer
        ];
        uint256 currentBitmap = signerNonceBitmap[wordPosition];
        if ((currentBitmap & nonceBit) != 0) revert NonceAlreadyUsed();
        signerNonceBitmap[wordPosition] = currentBitmap | nonceBit;

        bytes32 structHash;
        assembly ("memory-safe") {
            mstore(add(recoveryWords, 0x120), nonce)
            mstore(add(recoveryWords, 0x140), deadline)
            structHash := keccak256(recoveryWords, 0x160)
        }
        bytes32 digest = MessageHashUtils.toTypedDataHash(
            domainSeparator,
            structHash
        );
        if (
            !SignatureChecker.isValidSignatureNowCalldata(
                signer,
                digest,
                submittedSignature.signature
            )
        ) revert InvalidSignature();
    }

    /** @notice Ép giá trị hệ thống sang uint64 với kiểm tra chống truncate. */
    function _toUint64(uint256 value) private pure returns (uint64 result) {
        if (value > type(uint64).max) revert ValueTooLarge();
        result = uint64(value);
    }
}
