// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/**
 * @title ICommitteeGovernance
 * @notice Giao diện tối thiểu để các hợp đồng giải ngân đọc roster, epoch và circuit breaker của Ủy ban.
 */
interface ICommitteeGovernance {
    /// @notice Vai trò ghế trong roster hiện tại.
    enum SeatRole {
        None,
        Chair,
        Member
    }

    /// @notice Loại quyết định được CommitteeGovernance ghi nhận.
    enum DecisionKind {
        Disbursement,
        Arbitration
    }

    /// @notice Chữ ký EIP-712 kèm nonce và deadline chống phát lại.
    struct Signature {
        address signer;
        uint256 nonce;
        uint256 deadline;
        bytes signature;
    }

    /** @notice Trả vai trò ghế hiện tại của một địa chỉ. */
    function seatOf(address seat) external view returns (SeatRole);

    /** @notice Trả phiên bản roster hiện tại. */
    function committeeEpoch() external view returns (uint64);

    /** @notice Cho biết circuit breaker quản trị có đang hiệu lực hay không. */
    function paused() external view returns (bool);

    /** @notice Trả đúng năm ghế cùng vai trò hiện tại. */
    function getSeats()
        external
        view
        returns (address[5] memory seats, SeatRole[5] memory roles);

}
