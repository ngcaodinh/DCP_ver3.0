// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/** @notice Getter tối thiểu để kiểm tra nối dây một lần với Executor đúng token và kho dự án. */
interface IDisbursementExecutorBinding {
    /** @notice Token DCT mà Executor sử dụng. */
    function charityToken() external view returns (address);
    /** @notice Kho dự án mà Executor sử dụng. */
    function donationRanking() external view returns (address);
}
