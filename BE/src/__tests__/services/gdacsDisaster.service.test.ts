import { afterEach, describe, expect, it, vi } from 'vitest';
import { findActiveGdacsEvidenceForProject, isPointWithinGdacsAffectedGeometry } from '../../services/gdacsDisaster.service';

describe('GDACS affected geometry', () => {
  it('không bỏ qua điểm lỗi hoặc hole lỗi để biến vùng loại trừ thành hợp lệ', () => {
    const ring = [[105, 20], [106, 20], [106, 21], [105, 21], [105, 20]];
    expect(isPointWithinGdacsAffectedGeometry({ lat: 20.5, lng: 105.5 }, { type: 'Polygon', coordinates: [[...ring.slice(0, 2), ['bad', 20], ...ring.slice(2)]] })).toBe(false);
    expect(isPointWithinGdacsAffectedGeometry({ lat: 20.5, lng: 105.5 }, { type: 'Polygon', coordinates: [ring, [['bad', 20]]] })).toBe(false);
    expect(isPointWithinGdacsAffectedGeometry({ lat: 20.5, lng: 105.5 }, { type: 'Polygon', coordinates: [ring.slice(0, -1)] })).toBe(false);
  });
  it('chi chap nhan toa do nam trong Poly_Affected', () => {
    const geometry = {
      type: 'Polygon',
      coordinates: [[
        [105, 20],
        [106, 20],
        [106, 21],
        [105, 21],
        [105, 20]
      ]]
    };

    expect(isPointWithinGdacsAffectedGeometry({ lat: 20.5, lng: 105.5 }, geometry)).toBe(true);
    expect(isPointWithinGdacsAffectedGeometry({ lat: 22, lng: 105.5 }, geometry)).toBe(false);
  });

  it('tu choi geometry khong phai Polygon hoac MultiPolygon', () => {
    expect(isPointWithinGdacsAffectedGeometry({ lat: 20, lng: 105 }, { type: 'Point', coordinates: [105, 20] })).toBe(false);
  });

  it('tu choi toa do nam trong hole cua Polygon', () => {
    const geometry = {
      type: 'Polygon',
      coordinates: [
        [[105, 20], [107, 20], [107, 22], [105, 22], [105, 20]],
        [[105.4, 20.4], [106.6, 20.4], [106.6, 21.6], [105.4, 21.6], [105.4, 20.4]]
      ]
    };

    expect(isPointWithinGdacsAffectedGeometry({ lat: 21, lng: 106 }, geometry)).toBe(false);
    expect(isPointWithinGdacsAffectedGeometry({ lat: 20.2, lng: 105.2 }, geometry)).toBe(true);
  });

  it('chap nhan Polygon hop le trong MultiPolygon va van ton trong hole cua Polygon khac', () => {
    const geometry = {
      type: 'MultiPolygon',
      coordinates: [
        [
          [[105, 20], [107, 20], [107, 22], [105, 22], [105, 20]],
          [[105.4, 20.4], [106.6, 20.4], [106.6, 21.6], [105.4, 21.6], [105.4, 20.4]]
        ],
        [
          [[108, 20], [109, 20], [109, 21], [108, 21], [108, 20]]
        ]
      ]
    };

    expect(isPointWithinGdacsAffectedGeometry({ lat: 21, lng: 106 }, geometry)).toBe(false);
    expect(isPointWithinGdacsAffectedGeometry({ lat: 20.5, lng: 108.5 }, geometry)).toBe(true);
  });
});

describe('GDACS event adapter', () => {
  const now = new Date('2026-09-23T12:00:00Z');
  const event = { eventtype: 'FL', eventid: 123, episodeid: 1, iscurrent: true, fromdate: '2026-09-22T00:00:00Z', todate: '2026-09-24T00:00:00Z' };
  const geometry = { type: 'Polygon', coordinates: [[[105, 20], [106, 20], [106, 21], [105, 21], [105, 20]]] };
  afterEach(() => vi.restoreAllMocks());

  /** Tạo trang sự kiện đủ kích thước nhưng không hợp lệ để cần đọc tiếp trang sau. */
  function inactivePage(offset = 0): Response {
    return new Response(JSON.stringify({ type: 'FeatureCollection', features: Array.from({ length: 100 }, (_, index) => ({ properties: { ...event, eventid: offset + index + 1000, iscurrent: false } })) }));
  }

  it('nhận định danh số và dùng danh sách event phân cách dấu chấm phẩy theo API GDACS', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ type: 'FeatureCollection', features: [{ properties: event }] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ type: 'FeatureCollection', features: [{ properties: { name: 'Poly_Affected' }, geometry }] })));
    const evidence = await findActiveGdacsEvidenceForProject({ lat: 20.5, lng: 105.5 }, now, fetcher);
    expect(new URL(fetcher.mock.calls[0][0]).searchParams.get('eventlist')).toBe('FL;TC;EQ');
    expect(evidence).toMatchObject({ eventId: '123', episodeId: '1', verifiedAt: now, fromAt: new Date(event.fromdate), toAt: new Date(event.todate), geometrySha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
  });

  it('đọc timestamp GDACS không có múi giờ theo UTC kể cả máy chủ dùng múi giờ khác', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ type: 'FeatureCollection', features: [{ properties: { ...event, fromdate: '2026-09-23T12:00:00', todate: '2026-09-23T13:00:00' } }] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ type: 'FeatureCollection', features: [{ properties: { name: 'Poly_Affected' }, geometry }] })));
    const evidence = await findActiveGdacsEvidenceForProject({ lat: 20.5, lng: 105.5 }, now, fetcher);
    expect(evidence?.fromAt?.toISOString()).toBe('2026-09-23T12:00:00.000Z');
    expect(evidence?.toAt?.toISOString()).toBe('2026-09-23T13:00:00.000Z');
  });

  it.each([{ iscurrent: false }, { eventtype: 'DR' }, { eventtype: 'WF' }, { todate: '2026-09-22T00:00:00Z' }, { fromdate: 'invalid' }, { eventid: '../unsafe' }])('không lấy geometry cho sự kiện không hợp lệ %j', async override => {
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ type: 'FeatureCollection', features: [{ properties: { ...event, ...override } }] })));
    expect(await findActiveGdacsEvidenceForProject({ lat: 20.5, lng: 105.5 }, now, fetcher)).toBeNull();
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('không dùng polygon quốc gia làm vùng bị ảnh hưởng', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ type: 'FeatureCollection', features: [{ properties: event }] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ type: 'FeatureCollection', features: [{ properties: { name: 'Country' }, geometry }] })));
    expect(await findActiveGdacsEvidenceForProject({ lat: 20.5, lng: 105.5 }, now, fetcher)).toBeNull();
  });

  it('API lỗi không được biến thành evidence đạt điều kiện', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response('unavailable', { status: 503 }));
    await expect(findActiveGdacsEvidenceForProject({ lat: 20.5, lng: 105.5 }, now, fetcher)).rejects.toThrow('503');
  });

  it('tìm được sự kiện ở trang thứ hai và chỉ trả evidence của đúng sự kiện đã chọn', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(inactivePage())
      .mockResolvedValueOnce(new Response(JSON.stringify({ type: 'FeatureCollection', features: [{ properties: { ...event, eventid: 999 } }, { properties: event }] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ type: 'FeatureCollection', features: [{ properties: { name: 'Poly_Affected' }, geometry }] })));
    const evidence = await findActiveGdacsEvidenceForProject({ lat: 20.5, lng: 105.5 }, now, fetcher, { eventType: 'FL', eventId: '123' });
    expect(evidence?.eventId).toBe('123');
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(new URL(fetcher.mock.calls[0][0]).searchParams.get('pageNumber')).toBe('1');
    expect(new URL(fetcher.mock.calls[0][0]).searchParams.get('pageSize')).toBe('100');
    expect(new URL(fetcher.mock.calls[1][0]).searchParams.get('pageNumber')).toBe('2');
    expect(new URL(fetcher.mock.calls[2][0]).searchParams.get('eventid')).toBe('123');
    expect(fetcher.mock.calls.every(([, options]) => options.redirect === 'error')).toBe(true);
  });

  it('chỉ kết luận không có sự kiện sau trang cuối hợp lệ', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(inactivePage()).mockResolvedValueOnce(new Response(JSON.stringify({ type: 'FeatureCollection', features: [] })));
    expect(await findActiveGdacsEvidenceForProject({ lat: 20.5, lng: 105.5 }, now, fetcher)).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([{}, { features: [] }, { type: 'FeatureCollection', features: null }, { type: 'FeatureCollection', features: [null] }])('phân biệt response hỏng với kết luận ngoài vùng: %j', async body => {
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify(body)));
    await expect(findActiveGdacsEvidenceForProject({ lat: 20.5, lng: 105.5 }, now, fetcher)).rejects.toMatchObject({ statusCode: 503, errorCode: 'GDACS_UNAVAILABLE' });
  });

  it('không kết luận ngoài vùng nếu trang sau lỗi, lặp trang hoặc vượt giới hạn số trang', async () => {
    const failed = vi.fn().mockResolvedValueOnce(inactivePage()).mockResolvedValueOnce(new Response('failure', { status: 500 }));
    await expect(findActiveGdacsEvidenceForProject({ lat: 20.5, lng: 105.5 }, now, failed)).rejects.toMatchObject({ errorCode: 'GDACS_UNAVAILABLE' });
    const repeated = vi.fn().mockImplementation(async () => inactivePage());
    await expect(findActiveGdacsEvidenceForProject({ lat: 20.5, lng: 105.5 }, now, repeated)).rejects.toThrow('lặp trang');
    expect(repeated).toHaveBeenCalledTimes(2);
    let offset = 0;
    const full = vi.fn().mockImplementation(async () => { offset += 100; return inactivePage(offset); });
    await expect(findActiveGdacsEvidenceForProject({ lat: 20.5, lng: 105.5 }, now, full)).rejects.toMatchObject({ errorCode: 'GDACS_UNAVAILABLE' });
    expect(full).toHaveBeenCalledTimes(10);
  });

  it('giới hạn thời gian cả lượt xác minh và không mở request tiếp khi đã hết hạn', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    const fetcher = vi.fn().mockImplementation(async () => { clock.mockReturnValue(30_000); return inactivePage(); });
    await expect(findActiveGdacsEvidenceForProject({ lat: 20.5, lng: 105.5 }, now, fetcher)).rejects.toMatchObject({ errorCode: 'GDACS_UNAVAILABLE' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
