// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {DcpCharityToken} from "./DcpCharityToken.sol";
import {DcpDonationRanking} from "./DcpDonationRanking.sol";
import {ICommitteeGovernance} from "./ICommitteeGovernance.sol";
import {AuditorStaking} from "./AuditorStaking.sol";

/**
 * @notice Giao diện tối thiểu dùng để kiểm tra Vault được nối đúng Executor.
 */
interface IEmergencyReserveVaultBinding {
    /** @notice Trả địa chỉ Executor bất biến mà Vault đã nhận khi deploy. */
    function disbursementExecutor() external view returns (address);

    /** @notice Trả Governance bất biến mà Vault đang sử dụng. */
    function committeeGovernance() external view returns (ICommitteeGovernance);
}

/**
 * @title DisbursementExecutor
 * @author DCP Engineering Team
 * @notice Thực thi giải ngân sau quyết định của Ủy ban và cưỡng chế trần 97% theo cả vòng đời dự án.
 * @dev Trong kiến trúc mới chỉ Executor cần DISBURSEMENT_ROLE; Vault không giữ role và mọi khoản chi dùng chung spentTotal.
 */
contract DisbursementExecutor is
    AccessControl,
    Pausable,
    ReentrancyGuard,
    EIP712
{
    /// @notice Vai trò được phép tạo hồ sơ giải ngân nhưng không có quyền phê duyệt hoặc burn token.
    bytes32 private constant _REQUEST_CREATOR_ROLE =
        keccak256("REQUEST_CREATOR_ROLE");

    /// @notice Vai trò đối soát PayOS được phép hoàn tất một hồ sơ đã được Ủy ban duyệt.
    bytes32 private constant _FINALIZER_ROLE = keccak256("FINALIZER_ROLE");

    /// @notice Mẫu số basis point dùng chung cho các trần giải ngân.
    uint256 public constant BASIS_POINTS_DENOMINATOR = 10_000;

    /// @notice Phần 3% bắt buộc giữ lại để duy trì hệ thống.
    uint256 public constant WITHDRAWAL_RESERVE_BPS = 300;

    /// @notice Đợt giải ngân thường hoàn tất đầu tiên không vượt 25% tổng raised thô.
    uint256 private constant _FIRST_DISBURSEMENT_MAX_BPS = 2_500;

    /// @notice Thời hạn Ủy ban xử lý một hồ sơ giải ngân thường.
    uint256 private constant _TIMEOUT_SECONDS = 7 days;

    /// @notice Thời hạn nộp chứng từ sau một khoản ứng khẩn cấp.
    uint256 public constant POST_AUDIT_DEADLINE_DAYS = 14;

    /// @notice Trần bản ghi cutover để giữ constructor trong giới hạn gas và initcode deploy.
    uint256 public constant MAX_HISTORICAL_DISBURSEMENTS = 100;

    /// @dev Mọi phán quyết Luồng 4 bắt buộc có đủ năm ghế hiện tại.
    uint256 private constant _ARBITRATION_TOTAL_SEATS = 5;

    /// @dev Namespace tách quyết định giải ngân khỏi mọi subject khác trong CommitteeGovernance.
    bytes32 private constant _DISBURSEMENT_SUBJECT_TYPE =
        keccak256("DCP_DISBURSEMENT_REQUEST");

    /// @dev Namespace riêng cho quyết định hủy hồ sơ đã duyệt để chữ ký từ chối Pending không thể dùng lại.
    bytes32 private constant _DISBURSEMENT_CANCELLATION_SUBJECT_TYPE =
        keccak256("DCP_DISBURSEMENT_CANCELLATION");

    /// @dev Namespace tách phán quyết đóng băng khỏi các loại phán quyết khác.
    bytes32 private constant _PROJECT_FREEZE_SUBJECT_TYPE =
        keccak256("DCP_PROJECT_FREEZE");

    /// @dev Namespace tách phán quyết gỡ băng khỏi các loại phán quyết khác.
    bytes32 private constant _PROJECT_UNFREEZE_SUBJECT_TYPE =
        keccak256("DCP_PROJECT_UNFREEZE");

    /// @dev Namespace tách quyết định hậu kiểm khỏi hồ sơ giải ngân ban đầu.
    bytes32 private constant _EVIDENCE_CLEAR_SUBJECT_TYPE =
        keccak256("DCP_EMERGENCY_EVIDENCE_CLEAR");

    /// @dev Type hash dùng riêng trong domain của Executor để chữ ký không thể bị tiêu thụ trực tiếp tại Governance.
    bytes32 private constant _VOTE_TYPEHASH = keccak256(
        "Vote(uint8 kind,bytes32 subjectId,bool approved,bytes32 reasonHash,uint64 committeeEpoch,uint256 nonce,uint256 deadline)"
    );

    /// @dev Commitment khóa toàn bộ tham số reservation mà không lưu trùng bốn storage slot.
    bytes32 private constant _EMERGENCY_RESERVATION_TYPEHASH = keccak256(
        "EmergencyReservation(uint256 requestId,uint256 projectId,uint256 amount,bytes32 vendorRef)"
    );

    /// @dev Bảng ký tự cố định dùng để mã hoá vendor reference thành hex.
    bytes16 private constant _HEX_SYMBOLS = "0123456789abcdef";

    /// @notice Trạng thái vòng đời của hồ sơ giải ngân thường.
    enum RequestStatus {
        None,
        Pending,
        Approved,
        Executing,
        Completed,
        Rejected,
        Cancelled,
        Expired
    }

    /// @notice Nhãn mô tả hồ sơ; không làm thay đổi ngưỡng chữ ký.
    enum RequestMode {
        Normal,
        Emergency
    }

    /**
     * @notice Hồ sơ giải ngân thường được lưu trên chuỗi.
     * @dev Không lưu requiredApprovals hoặc raised ratio vì CommitteeGovernance là nguồn ngưỡng duy nhất.
     */
    struct DisbursementRequest {
        uint256 projectId;
        uint256 amount;
        address beneficiaryAddress;
        uint64 createdAt;
        uint64 timeoutDeadline;
        uint64 executedAt;
        RequestStatus status;
        RequestMode requestMode;
        bool exists;
        bytes32 rejectReasonHash;
        string evidenceCid;
        string emergencyReason;
    }

    /**
     * @notice Khoá chứng từ phát sinh sau một khoản ứng khẩn cấp.
     */
    struct EvidenceLock {
        uint256 amount;
        uint64 deadline;
        bool cleared;
    }

    /**
     * @notice Một khoản giải ngân đã hoàn tất trên hợp đồng cũ cần mang sang sổ mới.
     * @dev legacyRequestId phải tăng nghiêm ngặt để constructor phát hiện bản ghi trùng mà không cần storage phụ.
     */
    struct HistoricalDisbursement {
        uint256 legacyRequestId;
        uint256 projectId;
        uint256 amount;
        uint256 transactionId;
    }

    /**
     * @notice Đóng gói trạng thái vận hành của một dự án trong cùng storage slot.
     * @dev 64 + 64 + 112 + 8 + 8 = 256 bit; cờ đợt đầu và con trỏ khoá không tạo thêm mapping slot.
     */
    struct ProjectState {
        uint64 emergencyAdvanceSequence;
        uint64 arbitrationSequence;
        uint112 activeEvidenceLockIdPlusOne;
        bool hasCompletedNormalDisbursement;
        bool frozen;
    }

    /// @notice Token DCT bị burn khi một khoản chi được ghi nhận thành công.
    DcpCharityToken public immutable charityToken;

    /// @notice Nguồn snapshot tổng tiền đã gây quỹ của từng dự án.
    DcpDonationRanking public immutable donationRanking;

    /// @notice Nguồn roster, epoch và circuit breaker duy nhất của Ủy ban.
    ICommitteeGovernance public immutable committeeGovernance;

    /// @notice Tổng mọi khoản giải ngân thường và ứng khẩn cấp đã ghi nhận theo dự án.
    mapping(uint256 projectId => uint256 amount) public spentTotal;

    /// @notice Sequence, con trỏ khoá chứng từ và cờ đóng băng được đóng gói theo dự án.
    mapping(uint256 projectId => ProjectState state) private _projectStates;

    /// @notice Địa chỉ Vault được nối đúng một lần và không thể thay đổi.
    address public emergencyVault;
    /// @notice Kho cọc được nối một lần để thi hành phán quyết tịch thu 5/5.
    AuditorStaking public auditorStaking;
    error AuditorStakingAlreadyBound();
    error OutstandingApprovedPayment();
    error InvalidArbitrationReason();
    error ProjectIsClosed();
    event AuditorStakingBound(address indexed staking);
    event ProjectClosedByCommittee(uint256 indexed projectId, bytes32 indexed reasonHash);
    event AuditorSlashedByCommittee(address indexed staker, uint256 amount, bytes32 indexed reasonCodeHash, bytes32 reasonHash);

    /// @dev Khởi tạo ở 1 để lần tăng đầu tiên là 1 → 2, tránh cập nhật bộ đếm nóng từ zero sang non-zero.
    uint256 private _nextRequestId = 1;
    mapping(uint256 requestId => DisbursementRequest request)
        private _requests;
    mapping(address beneficiary => uint256 requestId)
        private _reservedRequestByBeneficiary;
    mapping(uint256 projectId => uint256 requestId)
        private _reservedRequestByProject;
    /// @notice Tổng ngân sách khẩn cấp đang giữ chỗ theo dự án trong lúc chờ PayOS.
    mapping(uint256 projectId => uint256 amount)
        public reservedEmergencyAmount;
    /// @notice Commitment của khoản ứng đang chờ PayOS; zero nghĩa là request không giữ chỗ.
    mapping(uint256 requestId => bytes32 commitment)
        public emergencyReservationCommitment;
    /// @notice Khoá PayOS transaction ID vào đúng một request đã hoàn tất để chống hạch toán lặp.
    mapping(uint256 transactionId => uint256 requestId)
        public finalizedRequestByTransactionId;
    mapping(uint256 projectId => EvidenceLock[] locks)
        private _evidenceLocks;

    /// @notice Bitmap nonce chống phát lại cho quyết định được ký riêng cho Executor.
    mapping(address signer => mapping(uint248 wordPosition => uint256 bitmap))
        public committeeNonceBitmap;

    /// @notice Địa chỉ đầu vào bằng zero, không có bytecode hoặc nối sai Executor.
    error InvalidAddress();

    /// @notice Mã dự án bằng zero.
    error InvalidProjectId();

    /// @notice Số tiền hoặc mã giao dịch không hợp lệ.
    error InvalidAmount();

    /// @notice CID chứng từ bắt buộc nhưng đang để trống.
    error EvidenceRequired();

    /// @notice Nhãn requestMode nằm ngoài enum hỗ trợ.
    error InvalidRequestMode();

    /// @notice Hồ sơ gắn nhãn Emergency nhưng thiếu lý do mô tả.
    error EmergencyReasonRequired();

    /// @notice Hồ sơ không tồn tại.
    error RequestNotFound();

    /// @notice Trạng thái hồ sơ không cho phép thao tác được yêu cầu.
    error InvalidRequestState();

    /// @notice Hồ sơ đã hết thời hạn bảy ngày.
    error RequestExpired();

    /// @notice Hồ sơ chưa hết thời hạn nên chưa thể đánh dấu Expired.
    error RequestNotExpired();

    /// @notice Lý do hủy hồ sơ đã duyệt bằng zero nên không đủ dấu vết đối soát.
    error InvalidCancellationReason();

    /// @notice Beneficiary đã có một hồ sơ đang giữ chỗ ngân sách.
    error DuplicateBeneficiaryPending();

    /// @notice Dự án đã có một hồ sơ đang giữ chỗ ngân sách.
    error DuplicateProjectPending();

    /// @notice Số tiền yêu cầu vượt ngân sách 97% còn khả dụng.
    error MaxWithdrawalExceeded(uint256 requested, uint256 maxAllowed);

    /// @notice PayOS transaction ID đã được dùng để hoàn tất một request khác.
    error TransactionAlreadyFinalized(
        uint256 transactionId,
        uint256 existingRequestId
    );

    /// @notice Dự án đang bị đóng băng bởi tranh chấp hoặc khoá chứng từ.
    error ProjectIsFrozen();

    /// @notice Chỉ EmergencyReserveVault đã nối mới được gọi cổng ứng khẩn cấp.
    error OnlyEmergencyVault();

    /// @notice Khoản ứng phải nhỏ hơn nghiêm ngặt ngân sách còn khả dụng.
    error InsufficientProjectBudget();

    /// @notice Vendor reference bằng zero nên không thể đối soát.
    error InvalidVendorReference();

    /// @notice Mã hồ sơ khẩn cấp bằng zero.
    error InvalidEmergencyRequestId();

    /// @notice Hồ sơ hoặc dự án đã có khoản ứng khẩn cấp đang giữ chỗ.
    error EmergencyReservationAlreadyExists();

    /// @notice Không tìm thấy khoản ứng khẩn cấp đang giữ chỗ.
    error EmergencyReservationNotFound();

    /// @notice Tham số finalize/release không khớp commitment đã khóa lúc phê duyệt.
    error EmergencyReservationMismatch();

    /// @notice Executor đã nối Vault trước đó và không cho phép thay địa chỉ.
    error AlreadyWired();

    /// @notice Trạng thái đóng/gỡ băng không tạo ra thay đổi.
    error InvalidFreezeState();

    /// @notice Phán quyết Luồng 4 không có đủ đúng một Chủ tịch và bốn Thành viên khác nhau.
    error ArbitrationRequiresUnanimity();

    /// @notice Không tồn tại khoá chứng từ được yêu cầu.
    error EvidenceLockNotFound();

    /// @notice Số khoá chứng từ của một dự án đã vượt sức chứa con trỏ đóng gói.
    error EvidenceLockCapacityExceeded();

    /// @notice Khoá chứng từ đã được gỡ trước đó.
    error EvidenceLockAlreadyCleared();

    /// @notice Khoá chứng từ không phải khoá đang hoạt động của dự án.
    error EvidenceLockNotActive();

    /// @notice Hash chứng từ hậu kiểm bằng zero.
    error InvalidEvidenceHash();

    /// @notice CommitteeGovernance đang bị tạm dừng.
    error GovernancePaused();

    /// @notice Danh sách chữ ký có ít hơn ba hoặc nhiều hơn năm phần tử.
    error InvalidSignatureCount();

    /// @notice Signer không giữ ghế trong roster hiện tại.
    error SignerNotSeated();

    /// @notice Một signer xuất hiện nhiều lần trong cùng quyết định.
    error DuplicateSigner();

    /// @notice Quyết định thiếu chữ ký bắt buộc của Chủ tịch.
    error ChairSignatureMissing();

    /// @notice Quyết định không đủ hai chữ ký Thành viên.
    error InsufficientMemberVotes();

    /// @notice Chữ ký đã quá deadline người ký chấp thuận.
    error SignatureExpired();

    /// @notice Nonce đã được signer sử dụng trong Executor.
    error NonceAlreadyUsed();

    /// @notice Chữ ký EIP-712 không hợp lệ trong domain của Executor.
    error InvalidSignature();

    /// @notice CommitteeGovernance chưa bootstrap đúng một Chủ tịch và bốn Thành viên riêng biệt.
    error InvalidCommitteeComposition();

    /// @notice Timestamp vượt miền uint64 của cấu trúc lưu trữ.
    error ValueTooLarge();

    /// @notice Manifest migration chứa giá trị zero hoặc legacyRequestId không tăng nghiêm ngặt.
    error InvalidHistoricalDisbursement();

    /// @notice Manifest migration quá lớn để deploy an toàn trong một constructor.
    error HistoricalDisbursementLimitExceeded(
        uint256 supplied,
        uint256 maximum
    );

    /**
     * @notice Giới hạn cổng ứng khẩn cấp cho đúng Vault đã được admin nối một lần.
     */
    modifier onlyEmergencyVault() {
        if (msg.sender != emergencyVault) revert OnlyEmergencyVault();
        _;
    }

    /// @notice Ghi nhận một hồ sơ giải ngân thường mới.
    event RequestCreated(
        uint256 indexed requestId,
        uint256 indexed projectId,
        address indexed beneficiary,
        uint256 amount,
        string evidenceCid,
        RequestMode requestMode
    );

    /// @notice Ghi nhận mọi lần chuyển trạng thái hồ sơ.
    event RequestStatusChanged(
        uint256 indexed requestId,
        RequestStatus previousStatus,
        RequestStatus newStatus,
        bytes32 reasonHash
    );

    /// @notice Ghi nhận khoản giải ngân thường đã được burn sau đối soát PayOS.
    event DisbursementExecuted(
        uint256 indexed requestId,
        uint256 indexed projectId,
        uint256 amount,
        address beneficiary,
        uint256 transactionId
    );

    /// @notice Ghi nhận trạng thái đóng băng thủ công sau phán quyết 5/5.
    event ProjectFreezeUpdated(
        uint256 indexed projectId,
        bool indexed isFrozen,
        uint64 sequence,
        bytes32 reasonHash
    );

    /// @notice Ghi nhận địa chỉ Vault đã được nối vĩnh viễn.
    event EmergencyVaultWired(address indexed vault);

    /// @notice Ghi nhận khoản ứng khẩn cấp dùng chung sổ spentTotal.
    /// @notice Ghi nhận ngân sách ứng khẩn cấp đã được giữ chỗ để chờ PayOS.
    event EmergencyAdvanceReserved(
        uint256 indexed requestId,
        uint256 indexed projectId,
        uint256 amount,
        bytes32 indexed vendorRef
    );

    /// @notice Ghi nhận khoản giữ chỗ được giải phóng sau quyết định hủy hợp lệ.
    event EmergencyAdvanceReservationReleased(
        uint256 indexed requestId,
        uint256 indexed projectId,
        uint256 amount,
        bytes32 indexed vendorRef
    );

    /// @notice Ghi nhận khoản ứng đã đối soát PayOS và dùng chung sổ spentTotal.
    event EmergencyAdvanceExecuted(
        uint256 indexed requestId,
        uint256 indexed projectId,
        uint256 amount,
        bytes32 indexed vendorRef,
        uint256 transactionId
    );

    /// @notice Ghi nhận khoá chứng từ mới sau khoản ứng khẩn cấp.
    event EvidenceLockOpened(
        uint256 indexed projectId,
        uint256 indexed lockId,
        uint256 amount
    );

    /// @notice Ghi nhận khoá chứng từ đã được Ủy ban gỡ.
    event EvidenceLockCleared(
        uint256 indexed projectId,
        uint256 indexed lockId,
        bytes32 evidenceHash,
        bool requiredUnanimity
    );

    /// @notice Ghi nhận một khoản đã chi ở hợp đồng cũ được nhập bất biến lúc deploy.
    event HistoricalDisbursementImported(
        uint256 indexed legacyRequestId,
        uint256 indexed projectId,
        uint256 amount,
        uint256 indexed transactionId
    );

    /**
     * @notice Khởi tạo Executor cùng các vai trò vận hành tối thiểu.
     * @dev Từ chối địa chỉ không có bytecode để giảm rủi ro cấu hình sai contract bất biến. Constructor cố ý non-payable vì Executor không quản lý native token, tránh ETH bị khóa ngoài ý muốn.
     * @param tokenAddress Địa chỉ DcpCharityToken.
     * @param rankingAddress Địa chỉ DcpDonationRanking.
     * @param committeeGovernanceAddress Địa chỉ CommitteeGovernance hiện hữu.
     * @param adminAddress Ví quản trị circuit breaker và wiring một lần.
     * @param requestCreatorAddress Tài khoản vận hành được tạo hồ sơ.
     * @param finalizerAddress Tài khoản đối soát PayOS được hoàn tất hồ sơ đã duyệt.
     * @param historicalDisbursements Các khoản Completed của hợp đồng cũ, sắp tăng dần theo legacyRequestId.
     */
    constructor(
        address tokenAddress,
        address rankingAddress,
        address committeeGovernanceAddress,
        address adminAddress,
        address requestCreatorAddress,
        address finalizerAddress,
        HistoricalDisbursement[] memory historicalDisbursements
    ) EIP712("DisbursementExecutor", "1") {
        if (tokenAddress == address(0)) revert InvalidAddress();
        if (rankingAddress == address(0)) revert InvalidAddress();
        if (committeeGovernanceAddress == address(0)) revert InvalidAddress();
        if (adminAddress == address(0)) revert InvalidAddress();
        if (requestCreatorAddress == address(0)) revert InvalidAddress();
        if (finalizerAddress == address(0)) revert InvalidAddress();
        if (tokenAddress.code.length == 0) revert InvalidAddress();
        if (rankingAddress.code.length == 0) revert InvalidAddress();
        if (committeeGovernanceAddress.code.length == 0) {
            revert InvalidAddress();
        }

        ICommitteeGovernance governance = ICommitteeGovernance(
            committeeGovernanceAddress
        );
        _validateCommitteeConfiguration(governance);
        DcpCharityToken token = DcpCharityToken(tokenAddress);
        DcpDonationRanking ranking = DcpDonationRanking(rankingAddress);
        if (address(ranking.charityToken()) != tokenAddress) {
            revert InvalidAddress();
        }
        charityToken = token;
        donationRanking = ranking;
        committeeGovernance = governance;

        uint256 previousLegacyRequestId;
        uint256 historicalCount = historicalDisbursements.length;
        if (historicalCount > MAX_HISTORICAL_DISBURSEMENTS) {
            revert HistoricalDisbursementLimitExceeded(
                historicalCount,
                MAX_HISTORICAL_DISBURSEMENTS
            );
        }
        for (uint256 i; i < historicalCount; ) {
            HistoricalDisbursement memory historical = historicalDisbursements[
                i
            ];
            if (
                historical.legacyRequestId <= previousLegacyRequestId ||
                historical.projectId == 0 ||
                historical.amount == 0 ||
                historical.transactionId == 0
            ) revert InvalidHistoricalDisbursement();

            // Bắt buộc dự án tồn tại trong đúng Ranking bất biến trước khi nhập số đã chi.
            ranking.getProjectSnapshot(historical.projectId);
            uint256 finalizedRequestId = finalizedRequestByTransactionId[
                historical.transactionId
            ];
            if (finalizedRequestId != 0) {
                revert TransactionAlreadyFinalized(
                    historical.transactionId,
                    finalizedRequestId
                );
            }

            spentTotal[historical.projectId] =
                spentTotal[historical.projectId] +
                historical.amount;
            _projectStates[historical.projectId]
                .hasCompletedNormalDisbursement = true;
            finalizedRequestByTransactionId[
                historical.transactionId
            ] = historical.legacyRequestId;
            previousLegacyRequestId = historical.legacyRequestId;
            emit HistoricalDisbursementImported(
                historical.legacyRequestId,
                historical.projectId,
                historical.amount,
                historical.transactionId
            );

            unchecked {
                ++i;
            }
        }

        _grantRole(DEFAULT_ADMIN_ROLE, adminAddress);
        _grantRole(_REQUEST_CREATOR_ROLE, requestCreatorAddress);
        _grantRole(_FINALIZER_ROLE, finalizerAddress);
    }

    /**
     * @notice Tạo hồ sơ giải ngân thường và giữ chỗ trong trần 97% của dự án.
     * @dev requestMode chỉ là metadata; mọi hồ sơ dùng cùng ngưỡng chữ ký trong CommitteeGovernance. Đợt thường hoàn tất đầu tiên bị chặn ở 25% raised thô, các đợt sau vẫn dùng chung trần vòng đời 97%.
     * @return requestId Mã hồ sơ tăng dần từ một.
     */
    function createDisbursementRequest(
        uint256 projectId,
        address beneficiary,
        uint256 amount,
        string calldata evidenceCid,
        uint8 requestMode,
        string calldata emergencyReason
    )
        external
        onlyRole(_REQUEST_CREATOR_ROLE)
        whenNotPaused
        nonReentrant
        returns (uint256 requestId)
    {
        if (projectId == 0) revert InvalidProjectId();
        if (beneficiary == address(0)) revert InvalidAddress();
        if (amount == 0) revert InvalidAmount();
        if (bytes(evidenceCid).length == 0) revert EvidenceRequired();
        if (requestMode > uint8(RequestMode.Emergency)) {
            revert InvalidRequestMode();
        }
        if (requestMode == uint8(RequestMode.Emergency)) {
            if (bytes(emergencyReason).length == 0) {
                revert EmergencyReasonRequired();
            }
        }
        ProjectState storage projectState = _projectStates[projectId];
        if (
            projectState.frozen ||
            projectState.activeEvidenceLockIdPlusOne != 0 ||
            reservedEmergencyAmount[projectId] != 0
        ) revert ProjectIsFrozen();
        if (_hasReservedRequest(_reservedRequestByProject[projectId])) {
            revert DuplicateProjectPending();
        }
        if (
            _hasReservedRequest(
                _reservedRequestByBeneficiary[beneficiary]
            )
        ) revert DuplicateBeneficiaryPending();

        uint256 raised = donationRanking
            .getProjectSnapshot(projectId)
            .totalDonationAmount;
        uint256 maxAllowed = _availableBudgetFromRaised(
            raised,
            spentTotal[projectId] + reservedEmergencyAmount[projectId]
        );
        if (!projectState.hasCompletedNormalDisbursement) {
            uint256 firstDisbursementCap = Math.mulDiv(
                raised,
                _FIRST_DISBURSEMENT_MAX_BPS,
                BASIS_POINTS_DENOMINATOR
            );
            if (firstDisbursementCap < maxAllowed) {
                maxAllowed = firstDisbursementCap;
            }
        }
        if (amount > maxAllowed) {
            revert MaxWithdrawalExceeded(amount, maxAllowed);
        }

        requestId = _nextRequestId;
        unchecked {
            _nextRequestId = requestId + 1;
        }

        uint256 currentTimestamp = block.timestamp;
        uint64 createdAt = _toUint64(currentTimestamp);
        uint64 timeoutDeadline = _toUint64(
            currentTimestamp + _TIMEOUT_SECONDS
        );
        DisbursementRequest storage request = _requests[requestId];
        request.projectId = projectId;
        request.amount = amount;
        request.beneficiaryAddress = beneficiary;
        request.createdAt = createdAt;
        request.timeoutDeadline = timeoutDeadline;
        request.status = RequestStatus.Pending;
        request.requestMode = RequestMode(requestMode);
        request.exists = true;
        request.evidenceCid = evidenceCid;
        request.emergencyReason = emergencyReason;

        _reservedRequestByProject[projectId] = requestId;
        _reservedRequestByBeneficiary[beneficiary] = requestId;

        emit RequestCreated(
            requestId,
            projectId,
            beneficiary,
            amount,
            evidenceCid,
            RequestMode(requestMode)
        );
        emit RequestStatusChanged(
            requestId,
            RequestStatus.None,
            RequestStatus.Pending,
            bytes32(0)
        );
    }

    /**
     * @notice Duyệt hồ sơ bằng chữ ký Chủ tịch và ít nhất hai Thành viên trong CommitteeGovernance.
     * @dev Relayer không cần role; quyền duyệt chỉ đến từ chữ ký EIP-712 hợp lệ.
     */
    function approveViaCommittee(
        uint256 requestId,
        bytes32 reasonHash,
        ICommitteeGovernance.Signature[] calldata signatures
    ) external whenNotPaused nonReentrant {
        DisbursementRequest storage request = _getPendingRequest(requestId);
        if (block.timestamp > request.timeoutDeadline) {
            revert RequestExpired();
        }
        if (isProjectFrozen(request.projectId)) revert ProjectIsFrozen();

        _verifyCommitteeDecision(
            ICommitteeGovernance.DecisionKind.Disbursement,
            disbursementSubjectId(requestId),
            true,
            reasonHash,
            signatures,
            false
        );

        _transitionRequest(
            requestId,
            request,
            RequestStatus.Approved,
            reasonHash
        );
    }

    /**
     * @notice Từ chối hồ sơ bằng cùng cơ chế chữ ký 3/5, kể cả khi dự án đang bị đóng băng.
     * @dev Cho phép từ chối khi đóng băng để không giữ chỗ ngân sách vô thời hạn.
     */
    function rejectViaCommittee(
        uint256 requestId,
        bytes32 reasonHash,
        ICommitteeGovernance.Signature[] calldata signatures
    ) external whenNotPaused nonReentrant {
        DisbursementRequest storage request = _getPendingRequest(requestId);
        if (block.timestamp > request.timeoutDeadline) {
            revert RequestExpired();
        }

        _verifyCommitteeDecision(
            ICommitteeGovernance.DecisionKind.Disbursement,
            disbursementSubjectId(requestId),
            false,
            reasonHash,
            signatures,
            false
        );

        // Pending request chưa từng có lý do từ chối; bỏ SSTORE zero -> zero khi caller không truyền lý do.
        if (reasonHash != bytes32(0)) {
            request.rejectReasonHash = reasonHash;
        }
        _clearReservation(
            request.projectId,
            request.beneficiaryAddress
        );
        _transitionRequest(
            requestId,
            request,
            RequestStatus.Rejected,
            reasonHash
        );
    }

    /**
     * @notice Đánh dấu hồ sơ Pending đã quá bảy ngày là Expired mà không cần quyền đặc biệt.
     * @dev Tách thao tác hết hạn khỏi nhánh revert để thay đổi state không bị rollback.
     */
    function expireRequest(uint256 requestId) external {
        DisbursementRequest storage request = _getPendingRequest(requestId);
        if (block.timestamp <= request.timeoutDeadline) {
            revert RequestNotExpired();
        }

        _clearReservation(
            request.projectId,
            request.beneficiaryAddress
        );
        _transitionRequest(
            requestId,
            request,
            RequestStatus.Expired,
            bytes32(0)
        );
    }

    /**
     * @notice Hủy hồ sơ đã duyệt sau khi finalizer xác nhận PayOS thất bại vĩnh viễn.
     * @dev Cần đồng thời quyền đối soát PayOS và quyết định 3/5 mới của Ủy ban; không bị chặn bởi pause vì chỉ giải phóng reservation và không burn token.
     */
    function cancelApprovedDisbursement(
        uint256 requestId,
        bytes32 reasonHash,
        ICommitteeGovernance.Signature[] calldata signatures
    ) external onlyRole(_FINALIZER_ROLE) nonReentrant {
        if (reasonHash == bytes32(0)) revert InvalidCancellationReason();
        DisbursementRequest storage request = _requests[requestId];
        if (!request.exists) revert RequestNotFound();
        if (request.status != RequestStatus.Approved) {
            revert InvalidRequestState();
        }

        _verifyCommitteeDecision(
            ICommitteeGovernance.DecisionKind.Disbursement,
            disbursementCancellationSubjectId(requestId),
            false,
            reasonHash,
            signatures,
            false
        );

        _clearReservation(request.projectId, request.beneficiaryAddress);
        _transitionRequest(
            requestId,
            request,
            RequestStatus.Cancelled,
            reasonHash
        );
    }

    /**
     * @notice Burn DCT sau khi PayOS đã chuyển khoản thành công cho hồ sơ được Ủy ban duyệt.
     * @dev Mỗi transactionId chỉ được gắn với một request. Không kiểm tra lại freeze vì PayOS có thể đã chuyển tiền sau bước Approved; ghi spentTotal và trạng thái trước external call, toàn bộ state rollback nếu token burn thất bại.
     * @return burnedAmount Số DCT đã burn.
     */
    function finalizeDisbursement(
        uint256 requestId,
        uint256 transactionId
    )
        external
        onlyRole(_FINALIZER_ROLE)
        whenNotPaused
        nonReentrant
        returns (uint256 burnedAmount)
    {
        if (transactionId == 0) revert InvalidAmount();
        DisbursementRequest storage request = _requests[requestId];
        if (!request.exists) revert RequestNotFound();
        if (request.status != RequestStatus.Approved) {
            revert InvalidRequestState();
        }
        uint256 finalizedRequestId = finalizedRequestByTransactionId[
            transactionId
        ];
        if (finalizedRequestId != 0) {
            revert TransactionAlreadyFinalized(
                transactionId,
                finalizedRequestId
            );
        }

        burnedAmount = request.amount;
        uint256 projectId = request.projectId;
        address beneficiary = request.beneficiaryAddress;
        ProjectState storage projectState = _projectStates[projectId];
        uint64 executedAt = _toUint64(block.timestamp);
        spentTotal[projectId] = spentTotal[projectId] + burnedAmount;
        finalizedRequestByTransactionId[transactionId] = requestId;
        if (!projectState.hasCompletedNormalDisbursement) {
            projectState.hasCompletedNormalDisbursement = true;
        }
        request.executedAt = executedAt;
        _clearReservation(projectId, beneficiary);
        _transitionRequest(
            requestId,
            request,
            RequestStatus.Completed,
            bytes32(0)
        );

        charityToken.burnForDisbursement(
            address(donationRanking),
            burnedAmount,
            _normalDisbursementCode(requestId)
        );

        emit DisbursementExecuted(
            requestId,
            projectId,
            burnedAmount,
            beneficiary,
            transactionId
        );
    }

    /**
     * @notice Giữ chỗ ngân sách dự án sau khi khoản ứng có đủ ba chữ ký.
     * @dev Chưa burn token tại bước này vì giao dịch PayOS chưa được xác nhận thành công.
     */
    function reserveEmergencyAdvance(
        uint256 requestId,
        uint256 projectId,
        uint256 amount,
        bytes32 vendorRef
    ) external onlyEmergencyVault whenNotPaused nonReentrant {
        if (requestId == 0) revert InvalidEmergencyRequestId();
        if (projectId == 0) revert InvalidProjectId();
        if (amount == 0) revert InvalidAmount();
        if (vendorRef == bytes32(0)) revert InvalidVendorReference();
        if (
            emergencyReservationCommitment[requestId] != bytes32(0) ||
            reservedEmergencyAmount[projectId] != 0
        ) revert EmergencyReservationAlreadyExists();
        if (isProjectFrozen(projectId)) revert ProjectIsFrozen();
        uint256 used = spentTotal[projectId] +
            _pendingAmount(projectId) +
            reservedEmergencyAmount[projectId];
        if (amount >= _availableBudget(projectId, used)) {
            revert InsufficientProjectBudget();
        }

        emergencyReservationCommitment[
            requestId
        ] = _emergencyReservationHash(
            requestId,
            projectId,
            amount,
            vendorRef
        );
        reservedEmergencyAmount[projectId] = amount;
        emit EmergencyAdvanceReserved(
            requestId,
            projectId,
            amount,
            vendorRef
        );
    }

    /**
     * @notice Hoàn tất khoản ứng sau khi finalizer đã đối soát PayOS thành công.
     * @dev Không kiểm tra lại freeze vì tiền ngân hàng có thể đã chuyển; mọi state rollback nếu burn thất bại.
     */
    function finalizeEmergencyAdvance(
        uint256 requestId,
        uint256 projectId,
        uint256 amount,
        bytes32 vendorRef,
        uint256 transactionId
    ) external onlyEmergencyVault whenNotPaused nonReentrant {
        if (transactionId == 0) revert InvalidAmount();
        bytes32 storedCommitment = emergencyReservationCommitment[
            requestId
        ];
        if (storedCommitment == bytes32(0)) {
            revert EmergencyReservationNotFound();
        }
        if (
            storedCommitment !=
            _emergencyReservationHash(
                requestId,
                projectId,
                amount,
                vendorRef
            )
        ) revert EmergencyReservationMismatch();

        uint256 finalizedRequestId = finalizedRequestByTransactionId[
            transactionId
        ];
        if (finalizedRequestId != 0) {
            revert TransactionAlreadyFinalized(
                transactionId,
                finalizedRequestId
            );
        }

        ProjectState storage projectState = _projectStates[projectId];
        uint64 advanceSequence = projectState.emergencyAdvanceSequence + 1;
        uint112 activeEvidenceLockIdPlusOne = _openEvidenceLock(
            projectId,
            amount
        );

        spentTotal[projectId] = spentTotal[projectId] + amount;
        finalizedRequestByTransactionId[transactionId] = requestId;
        projectState.emergencyAdvanceSequence = advanceSequence;
        projectState.activeEvidenceLockIdPlusOne = activeEvidenceLockIdPlusOne;
        delete reservedEmergencyAmount[projectId];
        delete emergencyReservationCommitment[requestId];

        charityToken.burnForDisbursement(
            address(donationRanking),
            amount,
            _emergencyAdvanceCode(
                projectId,
                advanceSequence,
                vendorRef
            )
        );

        emit EmergencyAdvanceExecuted(
            requestId,
            projectId,
            amount,
            vendorRef,
            transactionId
        );
    }

    /**
     * @notice Giải phóng khoản giữ chỗ khi ba bên ký hủy do PayOS thất bại vĩnh viễn.
     * @dev Không bị chặn bởi pause vì thao tác chỉ giảm quyền chi và không burn token.
     */
    function releaseEmergencyAdvance(
        uint256 requestId,
        uint256 projectId,
        uint256 amount,
        bytes32 vendorRef
    ) external onlyEmergencyVault nonReentrant {
        bytes32 storedCommitment = emergencyReservationCommitment[
            requestId
        ];
        if (storedCommitment == bytes32(0)) {
            revert EmergencyReservationNotFound();
        }
        if (
            storedCommitment !=
            _emergencyReservationHash(
                requestId,
                projectId,
                amount,
                vendorRef
            )
        ) revert EmergencyReservationMismatch();

        delete reservedEmergencyAmount[projectId];
        delete emergencyReservationCommitment[requestId];
        emit EmergencyAdvanceReservationReleased(
            requestId,
            projectId,
            amount,
            vendorRef
        );
    }

    /**
     * @notice Nối EmergencyReserveVault đúng một lần và khoá địa chỉ vĩnh viễn.
     * @dev Kiểm tra liên kết hai chiều trước SSTORE vì cấu hình sai không có đường sửa lại.
     */
    function setEmergencyVault(
        address vault
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (emergencyVault != address(0)) revert AlreadyWired();
        if (vault == address(0)) revert InvalidAddress();
        if (vault.code.length == 0) revert InvalidAddress();
        IEmergencyReserveVaultBinding vaultBinding = IEmergencyReserveVaultBinding(
                vault
            );
        if (vaultBinding.disbursementExecutor() != address(this)) {
            revert InvalidAddress();
        }
        if (
            address(vaultBinding.committeeGovernance()) !=
            address(committeeGovernance)
        ) revert InvalidAddress();

        emergencyVault = vault;
        emit EmergencyVaultWired(vault);
    }

    /** @notice Nối kho cọc đã trỏ về Executor, cùng DCT; không cho admin đổi nơi giữ cọc sau đó. */
    function setAuditorStaking(address staking) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (address(auditorStaking) != address(0)) revert AuditorStakingAlreadyBound();
        if (staking.code.length == 0) revert InvalidAddress();
        AuditorStaking candidate = AuditorStaking(staking);
        if (address(candidate.stakeToken()) != address(charityToken) || candidate.disbursementExecutor() != address(this)) revert InvalidAddress();
        auditorStaking = candidate;
        emit AuditorStakingBound(staking);
    }

    /** @notice Đóng vĩnh viễn dự án sau đủ 5/5; khoản đã duyệt phải đối soát hoặc hủy trước. */
    function closeProject(uint256 projectId, bytes32 reasonHash, ICommitteeGovernance.Signature[] calldata signatures) external whenNotPaused nonReentrant {
        if (projectId == 0) revert InvalidProjectId();
        if (reasonHash == bytes32(0)) revert InvalidArbitrationReason();
        if (donationRanking.getProjectSnapshot(projectId).projectStatus == DcpDonationRanking.ProjectStatus.Closed) revert ProjectIsClosed();
        uint256 requestId = _reservedRequestByProject[projectId];
        if (reservedEmergencyAmount[projectId] != 0 || (requestId != 0 && _requests[requestId].status == RequestStatus.Approved)) revert OutstandingApprovedPayment();
        _verifyCommitteeDecision(ICommitteeGovernance.DecisionKind.Arbitration, projectClosureSubjectId(projectId), true, reasonHash, signatures, true);
        // Hủy khoản Pending trong cùng transaction để giải phóng beneficiary; lỗi đóng kho rollback toàn bộ.
        if (requestId != 0 && _requests[requestId].status == RequestStatus.Pending) {
            DisbursementRequest storage request = _requests[requestId];
            _clearReservation(projectId, request.beneficiaryAddress);
            _transitionRequest(requestId, request, RequestStatus.Rejected, reasonHash);
        }
        // Closed phải khóa cả cổng tiền của Executor, không chỉ cổng nhận donation ở Ranking.
        _projectStates[projectId].frozen = true;
        donationRanking.setProjectStatus(projectId, DcpDonationRanking.ProjectStatus.Closed);
        emit ProjectClosedByCommittee(projectId, reasonHash);
    }

    /** @notice Tịch thu đúng số cọc/đối tượng/mã vụ việc được cả năm ghế ký, không cấp quyền tùy ý cho relayer. */
    function slashAuditor(address staker, uint256 amount, string calldata reasonCode, bytes32 reasonHash, ICommitteeGovernance.Signature[] calldata signatures) external whenNotPaused nonReentrant {
        if (address(auditorStaking) == address(0) || staker == address(0)) revert InvalidAddress();
        if (amount == 0) revert InvalidAmount();
        if (reasonHash == bytes32(0) || bytes(reasonCode).length == 0) revert InvalidArbitrationReason();
        _verifyCommitteeDecision(ICommitteeGovernance.DecisionKind.Arbitration, auditorSlashSubjectId(staker, amount, reasonCode), true, reasonHash, signatures, true);
        auditorStaking.slash(staker, amount, reasonCode);
        emit AuditorSlashedByCommittee(staker, amount, keccak256(bytes(reasonCode)), reasonHash);
    }

    /** @notice Subject riêng cho đóng vĩnh viễn, không thể tái dùng chữ ký freeze hoặc disbursement. */
    function projectClosureSubjectId(uint256 projectId) public pure returns (bytes32) {
        return keccak256(abi.encode("DCP:PROJECT:CLOSE", projectId));
    }

    /** @notice Commitment khóa cả kho cọc, người bị phạt, số tiền và mã vụ việc vào cùng chữ ký. */
    function auditorSlashSubjectId(address staker, uint256 amount, string calldata reasonCode) public view returns (bytes32) {
        return keccak256(abi.encode("DCP:AUDITOR:SLASH", address(auditorStaking), staker, amount, keccak256(bytes(reasonCode))));
    }

    /**
     * @notice Đóng băng dự án bằng phán quyết tuyệt đối 5/5 của roster hiện tại.
     * @dev sequence nằm trong subjectId để mỗi chu kỳ đóng/gỡ băng chỉ được ghi một lần.
     */
    function freezeProject(
        uint256 projectId,
        bytes32 reasonHash,
        ICommitteeGovernance.Signature[] calldata signatures
    ) external whenNotPaused nonReentrant {
        if (projectId == 0) revert InvalidProjectId();
        ProjectState storage projectState = _projectStates[projectId];
        if (projectState.frozen) revert InvalidFreezeState();
        donationRanking.getProjectSnapshot(projectId);
        uint64 sequence = projectState.arbitrationSequence + 1;
        _verifyCommitteeDecision(
            ICommitteeGovernance.DecisionKind.Arbitration,
            projectArbitrationSubjectId(projectId, true, sequence),
            true,
            reasonHash,
            signatures,
            true
        );

        projectState.arbitrationSequence = sequence;
        projectState.frozen = true;
        emit ProjectFreezeUpdated(projectId, true, sequence, reasonHash);
    }

    /**
     * @notice Gỡ trạng thái đóng băng Luồng 4 bằng phán quyết tuyệt đối 5/5.
     * @dev Không gỡ khoá chứng từ; hai nguyên nhân đóng băng được quản lý độc lập.
     */
    function unfreezeProject(
        uint256 projectId,
        bytes32 reasonHash,
        ICommitteeGovernance.Signature[] calldata signatures
    ) external whenNotPaused nonReentrant {
        if (donationRanking.getProjectSnapshot(projectId).projectStatus == DcpDonationRanking.ProjectStatus.Closed) revert ProjectIsClosed();
        ProjectState storage projectState = _projectStates[projectId];
        if (!projectState.frozen) revert InvalidFreezeState();
        uint64 sequence = projectState.arbitrationSequence + 1;
        _verifyCommitteeDecision(
            ICommitteeGovernance.DecisionKind.Arbitration,
            projectArbitrationSubjectId(projectId, false, sequence),
            true,
            reasonHash,
            signatures,
            true
        );

        projectState.arbitrationSequence = sequence;
        delete projectState.frozen;
        emit ProjectFreezeUpdated(projectId, false, sequence, reasonHash);
    }

    /**
     * @notice Gỡ khoá chứng từ bằng 3/5 trong hạn hoặc 5/5 khi đã quá hạn 14 ngày.
     * @dev Ngưỡng được chọn tại thời điểm giao dịch, không dựa vào dữ liệu cache ngoài chuỗi.
     */
    function clearEvidenceLock(
        uint256 projectId,
        uint256 lockId,
        bytes32 evidenceHash,
        ICommitteeGovernance.Signature[] calldata signatures
    ) external whenNotPaused nonReentrant {
        if (evidenceHash == bytes32(0)) revert InvalidEvidenceHash();
        EvidenceLock[] storage evidenceLocks = _evidenceLocks[projectId];
        if (lockId >= evidenceLocks.length) {
            revert EvidenceLockNotFound();
        }
        EvidenceLock storage evidenceLock = evidenceLocks[lockId];
        if (evidenceLock.cleared) revert EvidenceLockAlreadyCleared();
        ProjectState storage projectState = _projectStates[projectId];
        uint256 activeEvidenceLockIdPlusOne = projectState
            .activeEvidenceLockIdPlusOne;
        if (activeEvidenceLockIdPlusOne != lockId + 1) {
            revert EvidenceLockNotActive();
        }

        bool requiresUnanimity = block.timestamp > evidenceLock.deadline;
        ICommitteeGovernance.DecisionKind decisionKind = ICommitteeGovernance
            .DecisionKind
            .Disbursement;
        if (requiresUnanimity) {
            decisionKind = ICommitteeGovernance.DecisionKind.Arbitration;
        }

        _verifyCommitteeDecision(
            decisionKind,
            evidenceClearSubjectId(projectId, lockId),
            true,
            evidenceHash,
            signatures,
            requiresUnanimity
        );

        evidenceLock.cleared = true;
        // Slot vẫn non-zero nhờ sequence, tránh chu kỳ zero -> non-zero cho lần ứng kế tiếp.
        delete projectState.activeEvidenceLockIdPlusOne;
        emit EvidenceLockCleared(
            projectId,
            lockId,
            evidenceHash,
            requiresUnanimity
        );
    }

    /**
     * @notice Trả số thứ tự khoản ứng khẩn cấp đã thực hiện của dự án.
     */
    function emergencyAdvanceCount(
        uint256 projectId
    ) external view returns (uint256) {
        return _projectStates[projectId].emergencyAdvanceSequence;
    }

    /**
     * @notice Cho biết dự án đã hoàn tất ít nhất một đợt giải ngân thường hay chưa.
     * @dev Khoản ứng khẩn cấp không làm đổi cờ này và không thể né trần 25% của đợt thường đầu.
     */
    function hasCompletedNormalDisbursement(
        uint256 projectId
    ) external view returns (bool) {
        return _projectStates[projectId].hasCompletedNormalDisbursement;
    }

    /**
     * @notice Trả trạng thái đóng băng thủ công của dự án.
     */
    function projectFrozen(
        uint256 projectId
    ) external view returns (bool) {
        return _projectStates[projectId].frozen;
    }

    /**
     * @notice Trả số thứ tự phán quyết đóng hoặc gỡ băng của dự án.
     */
    function projectArbitrationSequence(
        uint256 projectId
    ) external view returns (uint64) {
        return _projectStates[projectId].arbitrationSequence;
    }

    /**
     * @notice Trả ngân sách còn khả dụng sau trần 97%, số đã chi và hồ sơ đang giữ chỗ.
     * @dev Trả zero thay vì underflow nếu used đã chạm cap.
     */
    function availableBudget(
        uint256 projectId
    ) public view returns (uint256) {
        if (projectId == 0) revert InvalidProjectId();
        uint256 used = spentTotal[projectId] +
            _pendingAmount(projectId) +
            reservedEmergencyAmount[projectId];
        return _availableBudget(projectId, used);
    }

    /**
     * @notice Cho biết dự án bị khoá bởi phán quyết Luồng 4 hoặc chứng từ khẩn cấp chưa được duyệt.
     * @dev Dùng con trỏ khoá đang hoạt động để giữ chi phí O(1), tránh quét mảng lịch sử không giới hạn.
     */
    function isProjectFrozen(
        uint256 projectId
    ) public view returns (bool) {
        ProjectState storage projectState = _projectStates[projectId];
        return
            projectState.frozen ||
            projectState.activeEvidenceLockIdPlusOne != 0 ||
            reservedEmergencyAmount[projectId] != 0;
    }

    /**
     * @notice Trả hồ sơ giải ngân theo requestId.
     */
    function getRequest(
        uint256 requestId
    ) external view returns (DisbursementRequest memory request) {
        request = _requests[requestId];
    }

    /**
     * @notice Trả một khoá chứng từ theo chỉ số tăng dần từ zero.
     */
    function getEvidenceLock(
        uint256 projectId,
        uint256 lockId
    ) external view returns (EvidenceLock memory evidenceLock) {
        if (lockId >= _evidenceLocks[projectId].length) {
            revert EvidenceLockNotFound();
        }
        evidenceLock = _evidenceLocks[projectId][lockId];
    }

    /**
     * @notice Trả số khoá chứng từ lịch sử của dự án.
     */
    function evidenceLockCount(
        uint256 projectId
    ) external view returns (uint256) {
        return _evidenceLocks[projectId].length;
    }

    /**
     * @notice Cho biết khoá chứng từ đang hoạt động đã quá hạn hay chưa.
     */
    function hasOverdueEvidence(
        uint256 projectId
    ) external view returns (bool) {
        uint256 lockIdPlusOne = _projectStates[projectId]
            .activeEvidenceLockIdPlusOne;
        if (lockIdPlusOne == 0) return false;
        return
            block.timestamp >
            _evidenceLocks[projectId][lockIdPlusOne - 1].deadline;
    }

    /**
     * @notice Tạo subjectId chuẩn cho quyết định duyệt hoặc từ chối giải ngân.
     */
    function disbursementSubjectId(
        uint256 requestId
    ) public pure returns (bytes32 subjectId) {
        bytes32 subjectType = _DISBURSEMENT_SUBJECT_TYPE;
        // Hai giá trị đều chiếm đúng một word nên vùng nhớ tạm tạo encoding y hệt abi.encode nhưng không cấp phát bytes.
        assembly ("memory-safe") {
            mstore(0x00, subjectType)
            mstore(0x20, requestId)
            subjectId := keccak256(0x00, 0x40)
        }
    }

    /**
     * @notice Tạo subjectId riêng cho quyết định hủy hồ sơ đã được Ủy ban duyệt.
     * @dev Namespace độc lập ngăn chữ ký từ chối khi Pending bị dùng làm chữ ký hủy sau bước Approved.
     */
    function disbursementCancellationSubjectId(
        uint256 requestId
    ) public pure returns (bytes32 subjectId) {
        bytes32 subjectType = _DISBURSEMENT_CANCELLATION_SUBJECT_TYPE;
        assembly ("memory-safe") {
            mstore(0x00, subjectType)
            mstore(0x20, requestId)
            subjectId := keccak256(0x00, 0x40)
        }
    }

    /**
     * @notice Tạo subjectId chuẩn cho một bước đóng hoặc gỡ băng dự án.
     */
    function projectArbitrationSubjectId(
        uint256 projectId,
        bool shouldFreeze,
        uint64 sequence
    ) public pure returns (bytes32 subjectId) {
        bytes32 subjectType = shouldFreeze
            ? _PROJECT_FREEZE_SUBJECT_TYPE
            : _PROJECT_UNFREEZE_SUBJECT_TYPE;
        // Các trường tĩnh được ghi thành ba word chuẩn ABI để giữ nguyên subjectId hiện hữu.
        assembly ("memory-safe") {
            let pointer := mload(0x40)
            mstore(pointer, subjectType)
            mstore(add(pointer, 0x20), projectId)
            mstore(add(pointer, 0x40), sequence)
            subjectId := keccak256(pointer, 0x60)
        }
    }

    /**
     * @notice Tạo subjectId chuẩn cho quyết định gỡ một khoá chứng từ.
     */
    function evidenceClearSubjectId(
        uint256 projectId,
        uint256 lockId
    ) public pure returns (bytes32 subjectId) {
        bytes32 subjectType = _EVIDENCE_CLEAR_SUBJECT_TYPE;
        // Các trường tĩnh được ghi thành ba word chuẩn ABI để tránh cấp phát động khi hash.
        assembly ("memory-safe") {
            let pointer := mload(0x40)
            mstore(pointer, subjectType)
            mstore(add(pointer, 0x20), projectId)
            mstore(add(pointer, 0x40), lockId)
            subjectId := keccak256(pointer, 0x60)
        }
    }

    /**
     * @notice Tạm dừng mọi đường tạo, duyệt, burn và thay đổi trạng thái quản trị của Executor.
     */
    function pauseContract() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _pause();
    }

    /**
     * @notice Mở lại Executor sau khi sự cố đã được xử lý.
     */
    function unpauseContract() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    /**
     * @notice Trả hồ sơ Pending hợp lệ hoặc revert bằng lỗi typed.
     */
    function _getPendingRequest(
        uint256 requestId
    ) private view returns (DisbursementRequest storage request) {
        request = _requests[requestId];
        if (!request.exists) revert RequestNotFound();
        if (request.status != RequestStatus.Pending) {
            revert InvalidRequestState();
        }
    }

    /**
     * @notice Cho biết request hiện vẫn giữ chỗ ngân sách hay không.
     */
    function _hasReservedRequest(
        uint256 requestId
    ) private view returns (bool) {
        if (requestId == 0) return false;
        RequestStatus status = _requests[requestId].status;
        return
            status == RequestStatus.Pending ||
            status == RequestStatus.Approved;
    }

    /**
     * @notice Trả amount của hồ sơ đang giữ chỗ cho dự án.
     */
    function _pendingAmount(
        uint256 projectId
    ) private view returns (uint256) {
        uint256 requestId = _reservedRequestByProject[projectId];
        return
            _hasReservedRequest(requestId)
                ? _requests[requestId].amount
                : 0;
    }

    /**
     * @notice Tính ngân sách khả dụng từ số tiền đã dùng được cache bởi hàm gọi.
     * @dev Phân số 97/100 tương đương chính xác 9700/10000; phép chia làm tròn xuống có chủ đích để không vượt trần.
     */
    function _availableBudget(
        uint256 projectId,
        uint256 used
    ) private view returns (uint256) {
        uint256 raised = donationRanking
            .getProjectSnapshot(projectId)
            .totalDonationAmount;
        return _availableBudgetFromRaised(raised, used);
    }

    /**
     * @notice Tính ngân sách 97% từ raised đã cache, dùng mulDiv để không overflow ở phép nhân.
     */
    function _availableBudgetFromRaised(
        uint256 raised,
        uint256 used
    ) private pure returns (uint256) {
        uint256 cap = Math.mulDiv(
            raised,
            BASIS_POINTS_DENOMINATOR - WITHDRAWAL_RESERVE_BPS,
            BASIS_POINTS_DENOMINATOR
        );
        return used >= cap ? 0 : cap - used;
    }

    /**
     * @notice Tạo commitment bất biến cho toàn bộ tham số của một khoản ứng đang giữ chỗ.
     * @dev Năm trường tĩnh được hash trực tiếp để thay bốn slot struct bằng một slot commitment.
     */
    function _emergencyReservationHash(
        uint256 requestId,
        uint256 projectId,
        uint256 amount,
        bytes32 vendorRef
    ) private pure returns (bytes32 commitment) {
        bytes32 typeHash = _EMERGENCY_RESERVATION_TYPEHASH;
        assembly ("memory-safe") {
            let pointer := mload(0x40)
            mstore(pointer, typeHash)
            mstore(add(pointer, 0x20), requestId)
            mstore(add(pointer, 0x40), projectId)
            mstore(add(pointer, 0x60), amount)
            mstore(add(pointer, 0x80), vendorRef)
            commitment := keccak256(pointer, 0xa0)
        }
    }

    /**
     * @notice Xoá hai con trỏ giữ chỗ của hồ sơ đang xử lý.
     */
    function _clearReservation(
        uint256 projectId,
        address beneficiary
    ) private {
        delete _reservedRequestByProject[projectId];
        delete _reservedRequestByBeneficiary[beneficiary];
    }

    /**
     * @notice Chuyển trạng thái hồ sơ và phát event audit thống nhất.
     */
    function _transitionRequest(
        uint256 requestId,
        DisbursementRequest storage request,
        RequestStatus newStatus,
        bytes32 reasonHash
    ) private {
        RequestStatus previousStatus = request.status;
        request.status = newStatus;
        emit RequestStatusChanged(
            requestId,
            previousStatus,
            newStatus,
            reasonHash
        );
    }

    /**
     * @notice Mở khoá chứng từ duy nhất đang hoạt động của dự án sau khoản ứng.
     * @return lockIdPlusOne Con trỏ một-based đủ nhỏ để đóng gói trong ProjectState.
     */
    function _openEvidenceLock(
        uint256 projectId,
        uint256 amount
    ) private returns (uint112 lockIdPlusOne) {
        EvidenceLock[] storage evidenceLocks = _evidenceLocks[projectId];
        uint256 lockId = evidenceLocks.length;
        // uint112 chứa được số lock lớn hơn mọi giới hạn khả thi,
        // nhưng vẫn kiểm tra rõ để downcast an toàn.
        if (lockId >= type(uint112).max) {
            revert EvidenceLockCapacityExceeded();
        }
        lockIdPlusOne = uint112(lockId + 1);
        uint64 deadline = _toUint64(
            block.timestamp + POST_AUDIT_DEADLINE_DAYS * 1 days
        );
        evidenceLocks.push();
        EvidenceLock storage evidenceLock = evidenceLocks[lockId];
        evidenceLock.amount = amount;
        evidenceLock.deadline = deadline;
        emit EvidenceLockOpened(projectId, lockId, amount);
    }

    /**
     * @notice Kiểm roster, ngưỡng, domain, deadline và nonce cho một quyết định của Executor.
     * @dev Domain riêng ngăn relayer tiêu thụ chữ ký ở CommitteeGovernance trước khi Executor cập nhật state.
     */
    function _verifyCommitteeDecision(
        ICommitteeGovernance.DecisionKind kind,
        bytes32 subjectId,
        bool approved,
        bytes32 reasonHash,
        ICommitteeGovernance.Signature[] calldata signatures,
        bool requiresUnanimity
    ) private {
        if (committeeGovernance.paused()) revert GovernancePaused();

        uint256 signatureCount = signatures.length;
        if (requiresUnanimity) {
            if (signatureCount != _ARBITRATION_TOTAL_SEATS) {
                revert ArbitrationRequiresUnanimity();
            }
        } else {
            if (signatureCount < 3) revert InvalidSignatureCount();
            if (signatureCount > _ARBITRATION_TOTAL_SEATS) {
                revert InvalidSignatureCount();
            }
        }

        uint64 committeeEpoch = committeeGovernance.committeeEpoch();
        bytes32 domainSeparator = _domainSeparatorV4();
        bytes32[8] memory voteWords;
        voteWords[0] = _VOTE_TYPEHASH;
        voteWords[1] = bytes32(uint256(uint8(kind)));
        voteWords[2] = subjectId;
        voteWords[3] = approved ? bytes32(uint256(1)) : bytes32(0);
        voteWords[4] = reasonHash;
        voteWords[5] = bytes32(uint256(committeeEpoch));
        bool hasChair;
        uint256 memberVotes;

        for (uint256 i; i < signatureCount; ) {
            ICommitteeGovernance.Signature calldata submittedSignature = signatures[
                i
            ];
            address signer = submittedSignature.signer;
            for (uint256 j; j < i; ) {
                if (signatures[j].signer == signer) {
                    if (requiresUnanimity) {
                        revert ArbitrationRequiresUnanimity();
                    }
                    revert DuplicateSigner();
                }
                unchecked {
                    ++j;
                }
            }
            ICommitteeGovernance.SeatRole signerRole = committeeGovernance
                .seatOf(signer);
            if (signerRole == ICommitteeGovernance.SeatRole.None) {
                revert SignerNotSeated();
            }

            _verifyAndConsumeCommitteeSignature(
                voteWords,
                domainSeparator,
                submittedSignature
            );

            if (signerRole == ICommitteeGovernance.SeatRole.Chair) {
                hasChair = true;
            } else {
                unchecked {
                    ++memberVotes;
                }
            }
            unchecked {
                ++i;
            }
        }

        if (requiresUnanimity) {
            if (!hasChair || memberVotes != 4) {
                revert ArbitrationRequiresUnanimity();
            }
        } else {
            if (!hasChair) revert ChairSignatureMissing();
            if (memberVotes < 2) revert InsufficientMemberVotes();
        }

    }

    /**
     * @notice Kiểm một chữ ký EIP-712 rồi đánh dấu nonce của signer trong Executor.
     * @dev SignatureChecker hỗ trợ đồng thời EOA và smart account ERC-1271; state tự rollback nếu cả quyết định thất bại.
     */
    function _verifyAndConsumeCommitteeSignature(
        bytes32[8] memory voteWords,
        bytes32 domainSeparator,
        ICommitteeGovernance.Signature calldata submittedSignature
    ) private {
        uint256 deadline = submittedSignature.deadline;
        if (block.timestamp > deadline) revert SignatureExpired();

        address signer = submittedSignature.signer;
        uint256 nonce = submittedSignature.nonce;
        uint248 wordPosition = uint248(nonce >> 8);
        uint256 nonceBit = uint256(1) << uint8(nonce);
        mapping(uint248 => uint256) storage signerNonceBitmap = committeeNonceBitmap[
            signer
        ];
        uint256 currentBitmap = signerNonceBitmap[wordPosition];
        if ((currentBitmap & nonceBit) != 0) revert NonceAlreadyUsed();
        signerNonceBitmap[wordPosition] = currentBitmap | nonceBit;

        bytes32 structHash;
        assembly ("memory-safe") {
            mstore(add(voteWords, 0xc0), nonce)
            mstore(add(voteWords, 0xe0), deadline)
            structHash := keccak256(voteWords, 0x100)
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
     * @notice Tạo mã burn duy nhất theo cả địa chỉ Executor và requestId.
     * @dev Namespace theo address(this) ngăn đụng idempotency khi phải deploy một Executor mới trên cùng DCT.
     */
    function _normalDisbursementCode(
        uint256 requestId
    ) private view returns (string memory) {
        bytes32 referenceHash = keccak256(
            abi.encode(address(this), requestId)
        );
        return
            string.concat("DISBURSEMENT:", _toHexString(referenceHash));
    }

    /**
     * @notice Tạo mã burn duy nhất theo Executor và toàn bộ định danh khoản ứng.
     * @dev Event nghiệp vụ đã chứa projectId/vendorRef; requestCode chỉ làm khóa idempotency của DCT.
     */
    function _emergencyAdvanceCode(
        uint256 projectId,
        uint256 advanceSequence,
        bytes32 vendorRef
    ) private view returns (string memory) {
        bytes32 referenceHash = keccak256(
            abi.encode(
                address(this),
                projectId,
                advanceSequence,
                vendorRef
            )
        );
        return
            string.concat(
                "EMERGENCY:",
                _toHexString(referenceHash)
            );
    }

    /**
     * @notice Chuyển bytes32 thành chuỗi hex cố định để mã burn không chứa byte điều khiển.
     */
    function _toHexString(
        bytes32 value
    ) private pure returns (string memory result) {
        bytes memory buffer = new bytes(64);
        for (uint256 i; i < 32; ) {
            uint8 currentByte = uint8(value[i]);
            uint256 bufferIndex = i << 1;
            buffer[bufferIndex] = _HEX_SYMBOLS[currentByte >> 4];
            buffer[bufferIndex + 1] = _HEX_SYMBOLS[currentByte & 0x0f];
            unchecked {
                ++i;
            }
        }
        result = string(buffer);
    }

    /**
     * @notice Kiểm Governance đã bootstrap đúng năm ví MetaMask riêng biệt trước khi khóa immutable.
     * @dev Constructor dừng sớm nếu cấu hình roster sai để tránh deploy một Executor không thể vận hành.
     */
    function _validateCommitteeConfiguration(
        ICommitteeGovernance governance
    ) private view {
        (
            address[5] memory seats,
            ICommitteeGovernance.SeatRole[5] memory roles
        ) = governance.getSeats();
        uint256 chairCount;
        uint256 memberCount;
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
            if (role == ICommitteeGovernance.SeatRole.Chair) {
                unchecked {
                    ++chairCount;
                }
            } else if (role == ICommitteeGovernance.SeatRole.Member) {
                unchecked {
                    ++memberCount;
                }
            } else {
                revert InvalidCommitteeComposition();
            }
            unchecked {
                ++i;
            }
        }
        if (
            chairCount != 1 ||
            memberCount != 4 ||
            governance.committeeEpoch() == 0
        ) revert InvalidCommitteeComposition();
    }

    /** @notice Ép timestamp sang uint64 với kiểm tra chống truncate. */
    function _toUint64(uint256 value) private pure returns (uint64 result) {
        if (value > type(uint64).max) revert ValueTooLarge();
        result = uint64(value);
    }
}
