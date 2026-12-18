// vision.js - image input support for the Z.AI bridge.
// Port of internal/app/vision.go. Z.AI's completion endpoint takes no inline
// images: every image is uploaded to /api/v1/files/ first and then referenced
// by file id, exactly like the chat.z.ai web client. Text-only requests pass
// through untouched (no `files` entry is ever added for them).
//
// Upload requires a logged-in ZAI_TOKEN; guest sessions get a 401 and are told
// so instead of a fake success.
const crypto = require('crypto');

const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60000;
const UPLOAD_TIMEOUT_MS = 120000;
const WORKERS = 4;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36';

// The upload response only needs a filename; the extension is cosmetic.
function extFromMime(mime) {
  const m = String(mime || '').toLowerCase().trim();
  if (m === 'image/png') return '.png';
  if (m === 'image/jpeg' || m === 'image/jpg') return '.jpg';
  if (m === 'image/gif') return '.gif';
  if (m === 'image/webp') return '.webp';
  if (m === 'image/bmp') return '.bmp';
  if (m === 'image/svg+xml') return '.svg';
  if (m === 'image/tiff') return '.tiff';
  if (m === 'image/avif') return '.avif';
  return '.bin';
}

// Sniff the formats Z.AI accepts. Better than trusting a header a third-party
// host controls, and node has no built-in content-type sniffer.
function sniffMime(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.toString('ascii', 0, 2) === 'BM') return 'image/bmp';
  if (buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a) return 'image/tiff';
  if (buf[0] === 0x4d && buf[1] === 0x4d && buf[3] === 0x2a) return 'image/tiff';
  if (buf.toString('ascii', 4, 8) === 'ftyp' && /avi[fs]/.test(buf.toString('ascii', 8, 12))) return 'image/avif';
  return '';
}

// OpenAI image part: {"type":"image_url","image_url":{"url":"..."}}.
function extractImageURL(part) {
  if (!part || part.type !== 'image_url') return '';
  const iu = part.image_url;
  if (!iu || typeof iu !== 'object') return '';
  return String(iu.url || '').trim();
}

function filenameFromURL(rawURL) {
  let base = '';
  try {
    const seg = new URL(rawURL).pathname.split('/').pop() || '';
    try {
      base = decodeURIComponent(seg);
    } catch (e) {
      base = seg;
    }
  } catch (e) {
    return '';
  }
  const clean = base.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100);
  return clean === '.' || clean === '..' ? '' : clean;
}

function decodeDataURL(rawURL) {
  const comma = rawURL.indexOf(',');
  if (comma < 0) throw new Error('malformed data URL (missing ",")');
  const header = rawURL.slice('data:'.length, comma);
  const payload = rawURL.slice(comma + 1);
  const segs = header.split(';');
  if (!segs.slice(1).some((s) => s.trim().toLowerCase() === 'base64')) {
    throw new Error('unsupported data URL encoding (only ;base64 is supported)');
  }
  const data = Buffer.from(payload, 'base64'); // lenient: padding and -/_ are handled
  if (data.length === 0 && payload.trim().length > 0) throw new Error('invalid base64 payload in data URL');
  if (data.length > MAX_IMAGE_BYTES) throw new Error(`image exceeds max size of ${MAX_IMAGE_BYTES} bytes`);
  let mime = segs[0].trim();
  if (!mime) mime = sniffMime(data) || 'application/octet-stream';
  return { data, filename: 'image' + extFromMime(mime), contentType: mime };
}

class VisionProcessor {
  constructor(options = {}) {
    const base = options.baseUrl;
    this.resolveBase =
      typeof base === 'function'
        ? base
        : () => (base || process.env.ZAI_BASE_URL || 'https://chat.z.ai').replace(/\/+$/, '');
    this.getToken = options.getToken || (() => '');
    // Called on a 401 so the caller can re-initialize the session once.
    this.refreshToken = options.refreshToken || null;
    this.fetchImpl = options.fetchImpl || ((url, init) => fetch(url, init));
    this.log = options.log || (() => {});
  }

  async download(rawURL) {
    let parsed;
    try {
      parsed = new URL(rawURL);
    } catch (e) {
      throw new Error(`invalid image URL "${rawURL}"`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`unsupported image URL scheme "${parsed.protocol.replace(':', '')}"`);
    }
    const resp = await this.fetchImpl(rawURL, {
      headers: { 'User-Agent': UA, Accept: 'image/*,*/*;q=0.8' },
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!resp.ok) throw new Error(`image download returned status ${resp.status} for ${rawURL}`);
    const data = Buffer.from(await resp.arrayBuffer());
    if (data.length > MAX_IMAGE_BYTES) throw new Error(`image exceeds max size of ${MAX_IMAGE_BYTES} bytes`);
    let contentType = sniffMime(data);
    if (!contentType) {
      const header = String(resp.headers.get('content-type') || '').split(';')[0].trim();
      contentType = header.startsWith('image/') ? header : 'application/octet-stream';
    }
    return {
      data,
      filename: filenameFromURL(rawURL) || 'image' + extFromMime(contentType),
      contentType,
    };
  }

  resolve(rawURL) {
    const url = String(rawURL || '').trim();
    if (!url) throw new Error('empty image URL');
    return url.startsWith('data:') ? decodeDataURL(url) : this.download(url);
  }

  async upload(img, attempt = 0) {
    let token = this.getToken();
    if (!token && this.refreshToken) token = await this.refreshToken();
    const base = this.resolveBase();
    const boundary = '----zai' + crypto.randomBytes(12).toString('hex');
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${img.filename}"\r\n` +
        (img.contentType ? `Content-Type: ${img.contentType}\r\n` : '') +
        '\r\n'
    );
    const body = Buffer.concat([head, img.data, Buffer.from(`\r\n--${boundary}--\r\n`)]);

    const resp = await this.fetchImpl(base + '/api/v1/files/', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'User-Agent': UA,
        Accept: 'application/json',
        'Content-Type': 'multipart/form-data; boundary=' + boundary,
      },
      body,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });

    if (resp.status === 401) {
      if (this.refreshToken && attempt === 0) {
        await this.refreshToken();
        return this.upload(img, attempt + 1);
      }
      throw new Error(
        'file upload unauthorized (401) - vision requires a logged-in ZAI_TOKEN, guest sessions cannot upload files'
      );
    }
    if (!resp.ok) {
      const text = (await resp.text()).slice(0, 300);
      throw new Error(`file upload failed: ${resp.status}: ${text}`);
    }
    const fileObj = await resp.json();
    if (!fileObj || !fileObj.id) {
      throw new Error('file upload: response missing file id');
    }
    return fileObj;
  }

  // Scan for image parts, upload them, rewrite their urls to file ids.
  // Throws on a bad request or a failed upload; callers answer 400.
  async process(messages) {
    const found = [];
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (!msg || !Array.isArray(msg.content)) continue; // string content has no images
      msg.content.forEach((part, p) => {
        const url = extractImageURL(part);
        if (url) found.push({ msgIndex: i, partIndex: p, url });
      });
    }
    if (found.length === 0) return { messages, files: null };
    if (found.length > MAX_IMAGES) {
      throw new Error(`too many images: ${found.length} provided, max ${MAX_IMAGES} per request`);
    }

    const refIDs = new Map();
    for (const f of found) {
      if (!refIDs.has(f.msgIndex)) refIDs.set(f.msgIndex, crypto.randomUUID());
    }

    // Bounded concurrency, order preserved: entries[idx] belongs to found[idx].
    const entries = new Array(found.length);
    const errors = new Array(found.length);
    let next = 0;
    const worker = async () => {
      while (next < found.length) {
        const idx = next++;
        const f = found[idx];
        try {
          const img = await this.resolve(f.url);
          const fileObj = await this.upload(img);
          entries[idx] = buildFileEntry(fileObj, img, refIDs.get(f.msgIndex));
        } catch (err) {
          errors[idx] = err;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(WORKERS, found.length) }, worker));

    const failed = errors.filter(Boolean).map((e) => e.message);
    if (failed.length) throw new Error(failed.join('; '));

    // Rewrite on a copy: the caller's array is left alone when nothing changed.
    const rewritten = JSON.parse(JSON.stringify(messages));
    for (let idx = 0; idx < found.length; idx++) {
      const { msgIndex, partIndex } = found[idx];
      rewritten[msgIndex].content[partIndex].image_url.url = entries[idx].id;
    }
    this.log(`[Vision] uploaded ${entries.length} image(s)`);
    return { messages: rewritten, files: entries };
  }
}

// The exact "files" entry the chat.z.ai web client sends with an attachment.
function buildFileEntry(fileObj, img, refUserMsgID) {
  const size =
    fileObj.meta && typeof fileObj.meta.size === 'number' && fileObj.meta.size > 0
      ? fileObj.meta.size
      : img.data.length;
  return {
    type: 'image',
    file: fileObj,
    id: fileObj.id,
    url: '/api/v1/files/' + fileObj.id,
    name: fileObj.filename || img.filename,
    status: 'uploaded',
    size,
    error: '',
    itemId: crypto.randomUUID(),
    media: 'image',
    uploadedAt: Date.now(),
    ref_user_msg_id: refUserMsgID,
  };
}

module.exports = {
  VisionProcessor,
  buildFileEntry,
  extractImageURL,
  decodeDataURL,
  sniffMime,
  extFromMime,
  filenameFromURL,
  MAX_IMAGES,
  MAX_IMAGE_BYTES,
};
