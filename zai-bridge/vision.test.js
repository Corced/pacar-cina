// vision.test.js - image upload helpers and VisionProcessor with an injected
// fetch (no network, no real Z.AI).
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  VisionProcessor,
  buildFileEntry,
  extractImageURL,
  decodeDataURL,
  sniffMime,
  extFromMime,
  filenameFromURL,
  MAX_IMAGES,
  MAX_IMAGE_BYTES,
} = require('./vision');

const PNG_HEADER = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

function pngDataURL(extra = Buffer.alloc(0)) {
  return 'data:image/png;base64,' + Buffer.concat([PNG_HEADER, extra]).toString('base64');
}

function jsonResponse(status, obj) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => obj,
    text: async () => JSON.stringify(obj),
    headers: { get: () => 'application/json' },
  };
}

// Records uploads and hands out per-call responses.
function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init, calls.length - 1);
  };
  fn.calls = calls;
  return fn;
}

test('extFromMime maps known types and falls back to .bin', () => {
  assert.equal(extFromMime('image/png'), '.png');
  assert.equal(extFromMime('image/jpeg'), '.jpg');
  assert.equal(extFromMime('IMAGE/JPG'), '.jpg');
  assert.equal(extFromMime('image/gif'), '.gif');
  assert.equal(extFromMime('image/webp'), '.webp');
  assert.equal(extFromMime('image/bmp'), '.bmp');
  assert.equal(extFromMime('image/svg+xml'), '.svg');
  assert.equal(extFromMime('image/tiff'), '.tiff');
  assert.equal(extFromMime('image/avif'), '.avif');
  assert.equal(extFromMime('application/octet-stream'), '.bin');
  assert.equal(extFromMime(undefined), '.bin');
});

test('sniffMime recognises magic bytes', () => {
  assert.equal(sniffMime(PNG_HEADER), 'image/png');
  assert.equal(sniffMime(Buffer.from([0xff, 0xd8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])), 'image/jpeg');
  assert.equal(sniffMime(Buffer.from('GIF89a------')), 'image/gif');
  assert.equal(sniffMime(Buffer.from('RIFF\x00\x00\x00\x00WEBP')), 'image/webp');
  assert.equal(sniffMime(Buffer.from('BM----------')), 'image/bmp');
  assert.equal(sniffMime(Buffer.from('II*\x00--------')), 'image/tiff');
  assert.equal(sniffMime(Buffer.from('MM\x00*--------')), 'image/tiff');
  assert.equal(sniffMime(Buffer.from('\x00\x00\x00\x18ftypavif')), 'image/avif');
  assert.equal(sniffMime(Buffer.from('not an image at all')), '');
  assert.equal(sniffMime(Buffer.alloc(4)), '');
});

test('filenameFromURL keeps the last path segment, sanitised and capped', () => {
  assert.equal(filenameFromURL('https://example.com/path/photo.png'), 'photo.png');
  assert.equal(filenameFromURL('https://example.com/a/my file(1).png?x=1'), 'my_file_1_.png');
  assert.equal(filenameFromURL('https://example.com/'), '');
  assert.equal(filenameFromURL('not a url'), '');
  assert.equal(filenameFromURL('https://example.com/..'), '');
  assert.equal(filenameFromURL('https://example.com/' + 'a'.repeat(150) + '.png').length, 100);
});

test('extractImageURL reads only image_url parts', () => {
  assert.equal(extractImageURL({ type: 'image_url', image_url: { url: ' https://x/y.png ' } }), 'https://x/y.png');
  assert.equal(extractImageURL({ type: 'image_url', image_url: 'https://x/y.png' }), '');
  assert.equal(extractImageURL({ type: 'text', text: 'hi' }), '');
  assert.equal(extractImageURL(null), '');
  assert.equal(extractImageURL({ type: 'image_url', image_url: { url: '' } }), '');
});

test('decodeDataURL handles base64 payloads and rejects malformed ones', () => {
  const ok = decodeDataURL('data:image/png;base64,' + PNG_HEADER.toString('base64'));
  assert.equal(ok.contentType, 'image/png');
  assert.equal(ok.filename, 'image.png');
  assert.deepEqual(ok.data, PNG_HEADER);

  // Unlabelled mime is sniffed from the bytes.
  const sniffed = decodeDataURL('data:;base64,' + PNG_HEADER.toString('base64'));
  assert.equal(sniffed.contentType, 'image/png');
  assert.equal(sniffed.filename, 'image.png');

  const unknown = decodeDataURL('data:;base64,' + Buffer.from('plain bytes here!!').toString('base64'));
  assert.equal(unknown.contentType, 'application/octet-stream');
  assert.equal(unknown.filename, 'image.bin');

  assert.throws(() => decodeDataURL('data:image/png'), /missing ","/);
  assert.throws(() => decodeDataURL('data:image/png,raw'), /only ;base64/);
  assert.throws(() => decodeDataURL('data:image/png;charset=utf-8,abc'), /only ;base64/);
});

test('decodeDataURL enforces the max size', () => {
  const big = 'data:image/png;base64,' + Buffer.alloc(MAX_IMAGE_BYTES + 1, 1).toString('base64');
  assert.throws(() => decodeDataURL(big), /exceeds max size/);
});

test('buildFileEntry shapes the chat.z.ai attachment record', () => {
  const img = { data: PNG_HEADER, filename: 'image.png', contentType: 'image/png' };
  const fileObj = { id: 'file-1', filename: 'server-name.png', meta: { size: 1234 } };
  const entry = buildFileEntry(fileObj, img, 'ref-id');
  assert.equal(entry.type, 'image');
  assert.equal(entry.file, fileObj);
  assert.equal(entry.id, 'file-1');
  assert.equal(entry.url, '/api/v1/files/file-1');
  assert.equal(entry.name, 'server-name.png');
  assert.equal(entry.status, 'uploaded');
  assert.equal(entry.size, 1234);
  assert.equal(entry.error, '');
  assert.equal(entry.media, 'image');
  assert.equal(entry.ref_user_msg_id, 'ref-id');
  assert.ok(entry.itemId && entry.uploadedAt);

  // Missing meta.size falls back to the uploaded byte count; name to local file.
  const fallback = buildFileEntry({ id: 'file-2' }, img, 'ref-2');
  assert.equal(fallback.size, PNG_HEADER.length);
  assert.equal(fallback.name, 'image.png');
});

test('VisionProcessor.process passes text-only requests straight through', async () => {
  const vp = new VisionProcessor({
    baseUrl: 'http://stub',
    getToken: () => 'tok',
    fetchImpl: fakeFetch(() => {
      throw new Error('no fetch expected');
    }),
  });
  const messages = [{ role: 'user', content: 'hi' }];
  const out = await vp.process(messages);
  assert.equal(out.messages, messages);
  assert.equal(out.files, null);
});

test('VisionProcessor.process uploads data URLs and rewrites urls to file ids', async () => {
  const fetchImpl = fakeFetch((url, init) => {
    assert.equal(url, 'http://stub/api/v1/files/');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.authorization, 'Bearer tok');
    assert.match(init.headers['Content-Type'], /^multipart\/form-data; boundary=----zai[0-9a-f]+$/);
    assert.ok(Buffer.isBuffer(init.body));
    const body = init.body.toString('latin1');
    assert.match(body, /name="file"; filename="image\.png"/);
    assert.match(body, /Content-Type: image\/png/);
    assert.ok(body.includes(PNG_HEADER.toString('latin1')));
    return jsonResponse(200, { id: 'file-abc', filename: 'image.png', meta: { size: 999 } });
  });
  const vp = new VisionProcessor({ baseUrl: 'http://stub/', getToken: () => 'tok', fetchImpl });

  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: pngDataURL() } }] },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: [{ type: 'image_url', image_url: { url: pngDataURL(Buffer.from('x')) } }] },
  ];
  const out = await vp.process(messages);
  assert.equal(out.files.length, 2);
  assert.equal(out.messages[0].content[1].image_url.url, 'file-abc');
  assert.equal(out.messages[2].content[0].image_url.url, 'file-abc');
  // Original array is untouched.
  assert.match(messages[0].content[1].image_url.url, /^data:image\/png;base64,/);
  // The upload URL has no double slash after the base.
  assert.equal(fetchImpl.calls[0].url, 'http://stub/api/v1/files/');
  // Images in different messages get different ref_user_msg_ids and itemIds.
  assert.notEqual(out.files[0].ref_user_msg_id, out.files[1].ref_user_msg_id);
  assert.notEqual(out.files[0].itemId, out.files[1].itemId);
  // Two images in one message share that message's ref_user_msg_id.
  const pair = await vp.process([
    {
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: pngDataURL() } },
        { type: 'image_url', image_url: { url: pngDataURL(Buffer.from('y')) } },
      ],
    },
  ]);
  assert.equal(pair.files.length, 2);
  assert.equal(pair.files[0].ref_user_msg_id, pair.files[1].ref_user_msg_id);
  assert.notEqual(pair.files[0].itemId, pair.files[1].itemId);
  assert.equal(out.files[0].id, 'file-abc');
  assert.equal(out.files[0].type, 'image');
  assert.equal(out.files[0].url, '/api/v1/files/file-abc');
  assert.equal(out.files[0].status, 'uploaded');
  assert.equal(out.files[0].media, 'image');
  assert.equal(out.files[0].size, 999);
  assert.equal(out.files[0].name, 'image.png');
});

test('VisionProcessor.process rejects more than MAX_IMAGES', async () => {
  const content = Array.from({ length: MAX_IMAGES + 1 }, () => ({
    type: 'image_url',
    image_url: { url: pngDataURL() },
  }));
  const vp = new VisionProcessor({
    baseUrl: 'http://stub',
    getToken: () => 'tok',
    fetchImpl: fakeFetch(() => jsonResponse(200, { id: 'never' })),
  });
  await assert.rejects(
    () => vp.process([{ role: 'user', content }]),
    /too many images: 11 provided, max 10 per request/
  );
});

test('VisionProcessor.upload refreshes once on 401 and reports guests honestly', async () => {
  let refreshed = 0;
  let token = 'expired';
  const fetchImpl = fakeFetch((url, init) => {
    if (init.headers.authorization === 'Bearer expired') return jsonResponse(401, { error: 'nope' });
    return jsonResponse(200, { id: 'file-new' });
  });
  const vp = new VisionProcessor({
    baseUrl: 'http://stub',
    getToken: () => token,
    refreshToken: async () => {
      refreshed++;
      token = 'fresh';
      return token;
    },
    fetchImpl,
  });
  const messages = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: pngDataURL() } }] }];
  const out = await vp.process(messages);
  assert.equal(refreshed, 1);
  assert.equal(fetchImpl.calls.length, 2);
  assert.equal(fetchImpl.calls[0].init.headers.authorization, 'Bearer expired');
  assert.equal(fetchImpl.calls[1].init.headers.authorization, 'Bearer fresh');
  assert.equal(out.files[0].id, 'file-new');
});

test('VisionProcessor.upload gives up after a second 401', async () => {
  let refreshed = 0;
  const fetchImpl = fakeFetch(() => jsonResponse(401, { error: 'nope' }));
  const vp = new VisionProcessor({
    baseUrl: 'http://stub',
    getToken: () => 'tok',
    refreshToken: async () => {
      refreshed++;
      return 'tok';
    },
    fetchImpl,
  });
  await assert.rejects(
    () =>
      vp.process([{ role: 'user', content: [{ type: 'image_url', image_url: { url: pngDataURL() } }] }]),
    /file upload unauthorized \(401\) - vision requires a logged-in ZAI_TOKEN/
  );
  assert.equal(refreshed, 1);
  assert.equal(fetchImpl.calls.length, 2);
});

test('VisionProcessor.upload surfaces non-2xx and missing id', async () => {
  const non2xx = new VisionProcessor({
    baseUrl: 'http://stub',
    getToken: () => 'tok',
    fetchImpl: fakeFetch(() => ({ status: 500, ok: false, text: async () => 'boom', json: async () => ({}) })),
  });
  await assert.rejects(
    () => non2xx.process([{ role: 'user', content: [{ type: 'image_url', image_url: { url: pngDataURL() } }] }]),
    /file upload failed: 500: .*boom/
  );

  const noId = new VisionProcessor({
    baseUrl: 'http://stub',
    getToken: () => 'tok',
    fetchImpl: fakeFetch(() => jsonResponse(200, { filename: 'x.png' })),
  });
  await assert.rejects(
    () => noId.process([{ role: 'user', content: [{ type: 'image_url', image_url: { url: pngDataURL() } }] }]),
    /response missing file id/
  );
});

test('VisionProcessor.download fetches http URLs and sniffs the type', async () => {
  const fetchImpl = fakeFetch(() => ({
    status: 200,
    ok: true,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/plain' : null) },
    arrayBuffer: async () => PNG_HEADER,
  }));
  const vp = new VisionProcessor({ baseUrl: 'http://stub', getToken: () => 'tok', fetchImpl });
  const img = await vp.download('http://127.0.0.1:1/path/pic.png');
  assert.equal(img.contentType, 'image/png');
  assert.equal(img.filename, 'pic.png');
  assert.deepEqual(img.data, PNG_HEADER);

  await assert.rejects(() => vp.download('ftp://example.com/a.png'), /unsupported image URL scheme "ftp"/);
  await assert.rejects(() => vp.download('not a url'), /invalid image URL/);
  assert.throws(() => vp.resolve(''), /empty image URL/);

  const failing = new VisionProcessor({
    baseUrl: 'http://stub',
    fetchImpl: fakeFetch(() => ({ status: 404, ok: false, headers: { get: () => null } })),
  });
  await assert.rejects(() => failing.download('http://127.0.0.1:1/missing.png'), /status 404/);
});
