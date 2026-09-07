const EVIDENCE_SHELL_CACHE = 'dcp-evidence-shell-v1';

/** Xác định route có thể dùng lại app shell đã tải, không lưu phản hồi API. */
function isEvidenceRoute(url) {
  return url.pathname.startsWith('/auditor') || url.pathname.startsWith('/organization');
}

/** Kích hoạt worker mới chỉ khi giao diện đã thông báo và người dùng xác nhận. */
self.addEventListener('message', event => {
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting();
});

/** Tạo cache rỗng sớm để trình duyệt có nơi lưu app shell sau lần truy cập online đầu tiên. */
self.addEventListener('install', event => {
  event.waitUntil(caches.open(EVIDENCE_SHELL_CACHE));
});

/** Nhận quyền điều khiển các tab ngay sau khi worker được kích hoạt. */
self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});

/** Chỉ cache static assets và navigation shell; API, upload và QR luôn đi mạng. */
self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

  if (url.pathname.startsWith('/_next/static/')) {
    event.respondWith(caches.match(request).then(cached => cached || fetch(request).then(response => {
      if (response.ok) void caches.open(EVIDENCE_SHELL_CACHE).then(cache => cache.put(request, response.clone()));
      return response;
    })));
    return;
  }

  if (request.mode !== 'navigate' || !isEvidenceRoute(url)) return;
  event.respondWith(fetch(request).then(response => {
    if (response.ok) void caches.open(EVIDENCE_SHELL_CACHE).then(cache => cache.put(request, response.clone()));
    return response;
  }).catch(() => caches.match(request).then(cached => cached || Response.error())));
});
