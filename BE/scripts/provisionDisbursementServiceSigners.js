// Dừng lệnh cũ trước khi nạp cấu hình hoặc kết nối RPC: backend không được giữ khóa ký thay con người.
console.error(
  'Lệnh provision:disbursement-signers đã ngừng sử dụng. ' +
  'Chủ tịch, Ủy viên và cơ quan giám sát phải tự ký bằng ví MetaMask qua portal quản trị. ' +
  'Xem docs/runbooks/qfgov-non-solidity-e2e.md để cấu hình Executor và vai kỹ thuật; ' +
  'không cấp vai duyệt tiền cho ví backend.'
);
process.exitCode = 1;
