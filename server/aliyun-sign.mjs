/* ACS3-HMAC-SHA256 request signing, as Alibaba Cloud's OpenAPI gateway checks
 * it (https://www.alibabacloud.com/help/en/sdk/product-overview/v3-request-structure-and-signature).
 *
 * The captcha service's own docs point here for VerifyIntelligentCaptcha
 * (https://www.alibabacloud.com/help/en/captcha/captcha2-0/use-cases/server-api-access):
 * POST / with x-acs-action / x-acs-version / x-acs-date / x-acs-signature-nonce,
 * form parameters in the body (not the query), and the body's sha256 in
 * x-acs-content-sha256. That matches the Go SDK's DoRequest for ReqBodyType
 * formData: CanonicalQueryString is empty, the form body is hashed, and every
 * x-acs-* header plus host and content-type is signed.
 *
 * One pure function, no network and no state: give it a request and a fixed
 * date/nonce and it returns the bytes the gateway would recompute, which is why
 * the worked example from those docs is a check in check-config.mjs. Signing is
 * the one part of the captcha verify that can be proven without an account. */
import { createHash, createHmac } from 'node:crypto';

const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

/* RFC 3986, which is what the signature is defined over: encodeURIComponent
 * leaves !'()* alone, and those have to be percent-encoded here. */
export const rfc3986 = (s) => encodeURIComponent(String(s))
  .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

/* Canonical query: sorted by name, RFC 3986-encoded, `k=v` joined by `&`.
 * Empty when the URL carries no query, which is the formData case. */
function canonicalQuery(u) {
  const pairs = [...u.searchParams.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return pairs.map(([k, v]) => rfc3986(k) + '=' + rfc3986(v)).join('&');
}

/**
 * @param {{ url: string, action: string, version: string, body?: string,
 *   contentType?: string, accessKeyId: string, accessKeySecret: string,
 *   date: string, nonce: string }} req
 * @returns {{ authorization: string, headers: Record<string, string>,
 *   payloadHash: string, canonicalRequest: string, stringToSign: string, signature: string }}
 */
export function acs3Headers(req) {
  const u = new URL(req.url);
  const body = req.body === undefined ? '' : req.body;
  const payloadHash = sha256(body);
  // Every x-acs-* header, plus host and content-type when sent, is signed. The
  // values here are exactly what goes on the wire, so the gateway's canonical
  // headers match byte for byte.
  /** @type {Record<string, string>} */
  const signed = {
    host: u.host,
    'x-acs-action': req.action,
    'x-acs-content-sha256': payloadHash,
    'x-acs-date': req.date,
    'x-acs-signature-nonce': req.nonce,
    'x-acs-version': req.version,
  };
  if (req.contentType) signed['content-type'] = req.contentType;
  const names = Object.keys(signed).sort();
  const canonicalHeaders = names.map((n) => n + ':' + signed[n] + '\n').join('');
  const canonicalRequest = [
    'POST',
    u.pathname || '/',
    canonicalQuery(u),
    canonicalHeaders,
    names.join(';'),
    payloadHash,
  ].join('\n');
  const stringToSign = 'ACS3-HMAC-SHA256\n' + sha256(canonicalRequest);
  const signature = createHmac('sha256', req.accessKeySecret).update(stringToSign).digest('hex');
  const { host, ...headers } = signed;
  return {
    authorization: 'ACS3-HMAC-SHA256 Credential=' + req.accessKeyId
      + ',SignedHeaders=' + names.join(';') + ',Signature=' + signature,
    headers,
    payloadHash,
    canonicalRequest,
    stringToSign,
    signature,
  };
}
