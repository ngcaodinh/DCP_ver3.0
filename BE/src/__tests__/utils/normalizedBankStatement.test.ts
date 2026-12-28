import { describe, expect, it } from 'vitest';
import { validateNormalizedBankStatementPage, validateNormalizedBankStatementScope, type NormalizedBankStatementPage } from '../../utils/normalizedBankStatement';

const cutoff = new Date('2026-10-11T00:00:00.000Z');
const base: NormalizedBankStatementPage = {
  provider: 'local-fixture', statementId: 'statement-1', accountHash: `0x${'a'.repeat(64)}`,
  from: '2026-10-10T00:00:00.000Z', to: '2026-10-10T23:59:59.000Z', observedAt: '2026-10-10T23:59:59.000Z',
  lines: [{ sourceReference: 'bank-line-1', accountHash: `0x${'a'.repeat(64)}`, direction: 'DEBIT', amountVnd: '2001',
  bookedAt: '2026-10-10T12:00:00.000Z', balanceAfterVnd: '9997999', providerTransferId: 'provider-1', rawEvidenceHash: `0x${'b'.repeat(64)}` }],
  nextCursor: null, pageHash: `0x${'c'.repeat(64)}`, signature: 'adapter-signature'
};

describe('normalized bank statement boundary', () => {
  it('scope chấp nhận đúng cutoff và giữ nguyên dữ liệu', () => {
    const scope = { provider: base.provider, statementId: base.statementId, accountHash: base.accountHash,
      from: base.from, to: cutoff.toISOString() };
    expect(validateNormalizedBankStatementScope(scope, cutoff)).toEqual(scope);
  });
  it.each([
    { from: '2026-10-12T00:00:00.000Z' }, { to: '2026-10-11T00:00:00.001Z' },
    { from: '2026-10-10T00:00:00.0001Z' }, { accountHash: 'invalid' },
    { provider: ' padded ' }, { extra: true }
  ])('scope từ chối cấu trúc hoặc khoảng thời gian sai %s', override => {
    expect(() => validateNormalizedBankStatementScope({ provider: base.provider, statementId: base.statementId,
      accountHash: base.accountHash, from: base.from, to: base.to, ...override }, cutoff)).toThrow();
  });
  it('accepts canonical page and preserves string amounts', () => {
    const page = validateNormalizedBankStatementPage(base, { expectedAccountHash: `0x${'a'.repeat(64)}`, cutoff });
    expect(page.lines[0].amountVnd).toBe('2001');
  });
  it.each([
    ['missing provider', { provider: '' }],
    ['non canonical amount', { lines: [{ ...base.lines[0], amountVnd: '02' }] }],
    ['unknown field', { extra: 'forged' }]
  ])('rejects malformed input: %s', (_label, override) => {
    expect(() => validateNormalizedBankStatementPage({ ...base, ...override }, { expectedAccountHash: `0x${'a'.repeat(64)}`, cutoff })).toThrowError();
  });
  it('rejects account mismatch and invalid validation context', () => {
    expect(() => validateNormalizedBankStatementPage({ ...base, accountHash: `0x${'d'.repeat(64)}` }, { expectedAccountHash: `0x${'a'.repeat(64)}`, cutoff })).toThrowError(/cutoff|tài khoản/i);
    expect(() => validateNormalizedBankStatementPage(base, { expectedAccountHash: '', cutoff })).toThrowError();
  });
  it('rejects range after cutoff or line outside page range', () => {
    expect(() => validateNormalizedBankStatementPage({ ...base, to: '2026-10-12T00:00:00.000Z' }, { expectedAccountHash: `0x${'a'.repeat(64)}`, cutoff })).toThrowError();
    expect(() => validateNormalizedBankStatementPage({ ...base, lines: [{ ...base.lines[0], bookedAt: '2026-10-09T23:59:59.000Z' }] }, { expectedAccountHash: `0x${'a'.repeat(64)}`, cutoff })).toThrowError();
  });
  it('rejects duplicate page hash and duplicate source reference', () => {
    expect(() => validateNormalizedBankStatementPage(base, { expectedAccountHash: `0x${'a'.repeat(64)}`, cutoff, previousPageHash: `0x${'c'.repeat(64)}` })).toThrowError(/replay/i);
    expect(() => validateNormalizedBankStatementPage({ ...base, lines: [base.lines[0], { ...base.lines[0], bookedAt: '2026-10-10T13:00:00.000Z' }] }, { expectedAccountHash: `0x${'a'.repeat(64)}`, cutoff })).toThrowError();
  });
  it('allows empty page only when the provider has a valid page envelope', () => {
    expect(validateNormalizedBankStatementPage({ ...base, lines: [], nextCursor: 'next-page' }, { expectedAccountHash: `0x${'a'.repeat(64)}`, cutoff }).nextCursor).toBe('next-page');
  });
  it('does not treat signature field as provider verification', () => {
    const page = validateNormalizedBankStatementPage({ ...base, signature: 'fixture-only' }, { expectedAccountHash: `0x${'a'.repeat(64)}`, cutoff });
    expect(page.signature).toBe('fixture-only');
  });

  it.each(['amountVnd', 'balanceAfterVnd'] as const)('rejects uint256 overflow in %s', field => {
    expect(() => validateNormalizedBankStatementPage({ ...base, lines: [{ ...base.lines[0], [field]: (1n << 256n).toString() }] },
      { expectedAccountHash: base.accountHash, cutoff })).toThrowError();
    const maximum = ((1n << 256n) - 1n).toString();
    expect(validateNormalizedBankStatementPage({ ...base, lines: [{ ...base.lines[0], [field]: maximum }] },
      { expectedAccountHash: base.accountHash, cutoff }).lines[0][field]).toBe(maximum);
  });
  it.each(['provider', 'statementId', 'nextCursor', 'signature'] as const)('does not silently trim signed field %s', field => {
    expect(() => validateNormalizedBankStatementPage({ ...base, [field]: ' padded ' },
      { expectedAccountHash: base.accountHash, cutoff })).toThrowError();
  });
  it.each(['sourceReference', 'providerTransferId'] as const)('does not silently trim line field %s', field => {
    expect(() => validateNormalizedBankStatementPage({ ...base, lines: [{ ...base.lines[0], [field]: ' padded ' }] },
      { expectedAccountHash: base.accountHash, cutoff })).toThrowError();
  });
  it('rejects observation before the end of statement coverage', () => {
    expect(() => validateNormalizedBankStatementPage({ ...base, observedAt: base.from },
      { expectedAccountHash: base.accountHash, cutoff })).toThrowError();
  });
  it('compares hash bytes consistently without changing the signed payload', () => {
    const uppercase = base.accountHash.toUpperCase().replace('0X', '0x');
    expect(validateNormalizedBankStatementPage({ ...base, accountHash: uppercase },
      { expectedAccountHash: base.accountHash, cutoff }).accountHash).toBe(uppercase);
    expect(() => validateNormalizedBankStatementPage(base, { expectedAccountHash: base.accountHash, cutoff,
      previousPageHash: base.pageHash.toUpperCase().replace('0X', '0x') })).toThrowError(/replay/i);
  });
  it.each([
    { expectedAccountHash: 'malformed' }, { previousPageHash: 'malformed' }, { cutoff: new Date(NaN) }
  ])('rejects invalid trusted context (%s)', override => {
    expect(() => validateNormalizedBankStatementPage(base, { expectedAccountHash: base.accountHash, cutoff, ...override })).toThrowError();
  });
  it.each(['2026-10-10T12:00:00+07:00', '2026-10-10T12:00:00.0001Z'])('rejects unsupported time precision/zone %s', bookedAt => {
    expect(() => validateNormalizedBankStatementPage({ ...base, lines: [{ ...base.lines[0], bookedAt }] },
      { expectedAccountHash: base.accountHash, cutoff })).toThrowError();
  });
  it('enforces bounded page size and preserves the input', () => {
    const input = { ...base, lines: Array.from({ length: 250 }, (_, index) => ({ ...base.lines[0], sourceReference: `ref-${index}` })) };
    const before = JSON.stringify(input);
    expect(validateNormalizedBankStatementPage(input, { expectedAccountHash: base.accountHash, cutoff })).toEqual(input);
    expect(JSON.stringify(input)).toBe(before);
    expect(() => validateNormalizedBankStatementPage({ ...input, lines: [...input.lines, { ...base.lines[0], sourceReference: 'ref-extra' }] },
      { expectedAccountHash: base.accountHash, cutoff })).toThrowError();
  });
  it.each(['-1', '+1', '1.5', '1e3', '', 2001, null])('rejects noncanonical amount %s', amountVnd => {
    expect(() => validateNormalizedBankStatementPage({ ...base, lines: [{ ...base.lines[0], amountVnd }] },
      { expectedAccountHash: base.accountHash, cutoff })).toThrowError();
  });
  it.each([
    { from: '2026-10-11T00:00:00.000Z' },
    { observedAt: '2026-10-11T00:00:00.001Z' },
    { lines: [{ ...base.lines[0], bookedAt: '2026-10-11T00:00:00.000Z' }] },
    { lines: [{ ...base.lines[0], accountHash: `0x${'d'.repeat(64)}` }] },
    { lines: [{ ...base.lines[0], rawEvidenceHash: 'invalid' }] },
    { pageHash: 'invalid' }, { signature: '' }
  ])('rejects an invalid page boundary (%s)', override => {
    expect(() => validateNormalizedBankStatementPage({ ...base, ...override },
      { expectedAccountHash: base.accountHash, cutoff })).toThrowError();
  });
  it('accepts exact cutoff, zero amount and nullable fields without claiming coverage', () => {
    const page = { ...base, to: cutoff.toISOString(), observedAt: cutoff.toISOString(), lines: [
      { ...base.lines[0], amountVnd: '0', bookedAt: base.from, balanceAfterVnd: null, providerTransferId: null },
      { ...base.lines[0], sourceReference: 'last-line', direction: 'CREDIT' as const, bookedAt: cutoff.toISOString() }
    ] };
    expect(validateNormalizedBankStatementPage(page, { expectedAccountHash: base.accountHash, cutoff, previousPageHash: null })).toEqual(page);
    expect(validateNormalizedBankStatementPage({ ...base, lines: [] }, { expectedAccountHash: base.accountHash, cutoff }).lines).toEqual([]);
  });
});
