import { createCipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { MutableFile, Storage } from 'megajs';

const INITIAL_CHUNK_SIZE = 128 * 1024;
const CHUNK_SIZE_INCREMENT = 128 * 1024;
export const MEGA_UPLOAD_MAX_CHUNK_SIZE = 1024 * 1024;
const MAX_PHOTO_SIZE = 20 * 1024 * 1024;
const MAX_VIDEO_SIZE = 150 * 1024 * 1024;
const MAX_PREVIEW_IMAGE_BYTES = 512 * 1024;
const TOKEN_TTL_MS = 6 * 60 * 60 * 1000;
const PHOTO_CATEGORIES = new Set([
  'selfie',
  'inverter_photo',
  'earthing_photo',
  'dimensions_photo',
  'other_photo'
]);
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

class UploadError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function getMegaUploadChunkSize(offset, fileSize) {
  if (offset === fileSize) return 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > fileSize) {
    throw new UploadError(400, 'Upload position is invalid.');
  }
  let position = 0;
  let chunkSize = INITIAL_CHUNK_SIZE;
  while (position < offset && chunkSize < MEGA_UPLOAD_MAX_CHUNK_SIZE) {
    position += chunkSize;
    chunkSize = Math.min(chunkSize + CHUNK_SIZE_INCREMENT, MEGA_UPLOAD_MAX_CHUNK_SIZE);
  }
  if (
    offset < position ||
    (offset > position && (offset - position) % MEGA_UPLOAD_MAX_CHUNK_SIZE !== 0)
  ) {
    throw new UploadError(400, 'Upload position is invalid.');
  }
  return Math.min(chunkSize, fileSize - offset);
}

function createAesBlockCipher(key) {
  const cipher = createCipheriv('aes-128-ecb', key, Buffer.alloc(0));
  cipher.setAutoPadding(false);
  const encrypt = (data) => cipher.update(data);
  encrypt.finish = () => cipher.final();
  return encrypt;
}

function aesCbc(key, data) {
  const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

function createMacState(key) {
  const nonce = key.subarray(16, 24);
  const mac = Buffer.alloc(16);
  nonce.copy(mac, 0);
  nonce.copy(mac, 8);
  return {
    mac: mac.toString('base64url'),
    macs: [],
    pos: 0,
    posNext: 131072,
    increment: 131072
  };
}

function updateMacState(key, state, data) {
  const aesKey = key.subarray(0, 16);
  const nonce = key.subarray(16, 24);
  const encryptBlock = createAesBlockCipher(aesKey);
  let mac = Buffer.from(state.mac, 'base64url');
  const macs = state.macs.map((value) => Buffer.from(value, 'base64url'));
  let pos = state.pos;
  let posNext = state.posNext;
  let increment = state.increment;

  for (let offset = 0; offset < data.length; offset += 16) {
    const block = Buffer.alloc(16);
    data.copy(block, 0, offset, Math.min(offset + 16, data.length));
    for (let index = 0; index < 16; index += 1) block[index] ^= mac[index];
    mac = encryptBlock(block);
    pos += 16;
    if (pos >= posNext) {
      macs.push(Buffer.from(mac));
      nonce.copy(mac, 0);
      nonce.copy(mac, 8);
      if (increment < 1048576) increment += 131072;
      posNext += increment;
    }
  }
  encryptBlock.finish();

  return {
    mac: mac.toString('base64url'),
    macs: macs.map((value) => value.toString('base64url')),
    pos,
    posNext,
    increment
  };
}

function finishMac(state, key) {
  const macs = state.macs.map((value) => Buffer.from(value, 'base64url'));
  macs.push(Buffer.from(state.mac, 'base64url'));
  let mac = Buffer.alloc(16);
  const encryptBlock = createAesBlockCipher(key.subarray(0, 16));
  for (const item of macs) {
    for (let index = 0; index < 16; index += 1) mac[index] ^= item[index];
    mac = encryptBlock(mac);
  }
  encryptBlock.finish();
  const result = Buffer.alloc(8);
  result.writeInt32BE(mac.readInt32BE(0) ^ mac.readInt32BE(4), 0);
  result.writeInt32BE(mac.readInt32BE(8) ^ mac.readInt32BE(12), 4);
  return result;
}

function encryptChunk(fileKey, offset, plaintext) {
  if (offset % 16 !== 0) throw new UploadError(400, 'Upload offset is invalid.');
  const counter = Buffer.alloc(16);
  fileKey.copy(counter, 0, 16, 24);
  counter.writeBigUInt64BE(BigInt(offset / 16), 8);
  const cipher = createCipheriv('aes-128-ctr', fileKey.subarray(0, 16), counter);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

function mergeKeyAndMac(fileKey, mac) {
  const merged = Buffer.alloc(32);
  fileKey.copy(merged);
  mac.copy(merged, 24);
  for (let index = 0; index < 16; index += 1) {
    merged[index] ^= merged[16 + index];
  }
  return merged;
}

export function createMegaUploadMacState(fileKey) {
  return createMacState(fileKey);
}

export function updateMegaUploadMacState(fileKey, state, data) {
  return updateMacState(fileKey, state, data);
}

export function encryptMegaUploadChunk(fileKey, offset, plaintext) {
  return encryptChunk(fileKey, offset, plaintext);
}

export function finishMegaUploadFileKey(fileKey, state) {
  return mergeKeyAndMac(fileKey, finishMac(state, fileKey));
}

function encode64(buffer) {
  return buffer.toString('base64url');
}

function encodeToken(payload, secret) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${signature}`;
}

function decodeToken(token, secret) {
  if (typeof token !== 'string' || token.length > 12000) {
    throw new UploadError(400, 'Upload session is invalid or expired.');
  }
  const [encoded, signature, extra] = token.split('.');
  if (!encoded || !signature || extra) {
    throw new UploadError(400, 'Upload session is invalid or expired.');
  }
  const expected = createHmac('sha256', secret).update(encoded).digest();
  let actual;
  try {
    actual = Buffer.from(signature, 'base64url');
  } catch {
    throw new UploadError(400, 'Upload session is invalid or expired.');
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new UploadError(400, 'Upload session is invalid or expired.');
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    throw new UploadError(400, 'Upload session is invalid or expired.');
  }
  if (!payload || Number(payload.expiresAt) <= Date.now()) {
    throw new UploadError(410, 'Upload session has expired. Start the upload again.');
  }
  return payload;
}

function cleanFileName(value) {
  const name = String(value || '')
    .normalize('NFKC')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\.\.+/g, '_')
    .trim()
    .slice(0, 120);
  if (!name || name === '.' || name === '..') {
    throw new UploadError(400, 'A valid file name is required.');
  }
  return name;
}

function validateUploadMetadata(body) {
  const category = String(body.category || '').trim();
  const isVideo = category === 'video_360';
  if (!isVideo && !PHOTO_CATEGORIES.has(category)) {
    throw new UploadError(400, 'Select a valid survey media category.');
  }
  const fileSize = Number(body.sizeBytes);
  if (!Number.isSafeInteger(fileSize) || fileSize < 1 ||
    fileSize > (isVideo ? MAX_VIDEO_SIZE : MAX_PHOTO_SIZE)) {
    throw new UploadError(400, isVideo
      ? '360° videos must be 150 MB or smaller.'
      : 'Survey photos must be 20 MB or smaller.');
  }
  const mimeType = String(body.mimeType || '').toLowerCase();
  const validMimeType = isVideo
    ? mimeType.startsWith('video/')
    : mimeType === 'image/jpeg';
  if (!validMimeType) {
    throw new UploadError(400, isVideo
      ? 'Upload a supported video file.'
      : 'Survey photos must be compressed as JPEG.');
  }
  return {
    category,
    fileName: cleanFileName(body.fileName),
    mimeType,
    sizeBytes: fileSize
  };
}

function decodePreviewImage(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 700000) {
    throw new UploadError(413, 'Preview image is too large.');
  }
  const image = Buffer.from(value, 'base64');
  if (
    image.length < 3 ||
    image.length > MAX_PREVIEW_IMAGE_BYTES ||
    image.toString('base64') !== value ||
    image[0] !== 0xff ||
    image[1] !== 0xd8 ||
    image[2] !== 0xff
  ) {
    throw new UploadError(400, 'Preview image must be a valid JPEG under 512 KB.');
  }
  return image;
}

function getSecret(config) {
  const secret = String(config.tokenSecret || '');
  if (Buffer.byteLength(secret) < 32) {
    throw new UploadError(500, 'MEGA_UPLOAD_TOKEN_SECRET must be configured with at least 32 characters.');
  }
  return secret;
}

export function generateMegaTotp(secret, timestamp = Date.now()) {
  const encoded = String(secret || '').replace(/[\s=-]/g, '').toUpperCase();
  if (!encoded) return '';
  let accumulator = 0;
  let bits = 0;
  const keyBytes = [];
  for (const character of encoded) {
    const value = BASE32_ALPHABET.indexOf(character);
    if (value < 0) throw new UploadError(500, 'MEGA_TOTP_SECRET must be a valid base32 secret.');
    accumulator = (accumulator << 5) | value;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      keyBytes.push((accumulator >> bits) & 255);
      accumulator &= (1 << bits) - 1;
    }
  }
  if (!keyBytes.length) throw new UploadError(500, 'MEGA_TOTP_SECRET must be a valid base32 secret.');
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(timestamp / 30000)));
  const digest = createHmac('sha1', Buffer.from(keyBytes)).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  const code = (
    ((digest[offset] & 127) << 24) |
    ((digest[offset + 1] & 255) << 16) |
    ((digest[offset + 2] & 255) << 8) |
    (digest[offset + 3] & 255)
  ) % 1000000;
  return String(code).padStart(6, '0');
}

function getMegaCredentials(config) {
  const email = String(config.email || '').trim();
  const password = String(config.password || '');
  if (!email || !password) {
    throw new UploadError(500, 'MEGA_EMAIL and MEGA_PASSWORD must be configured in deployment secrets.');
  }
  const credentials = { email, password };
  if (config.totpSecret) {
    credentials.secondFactorCode = generateMegaTotp(config.totpSecret);
  }
  return credentials;
}

async function openStorage(config, storageFactory) {
  const credentials = getMegaCredentials(config);
  const storage = storageFactory({
    ...credentials,
    keepalive: false
  });
  await storage.ready;
  return storage;
}

async function closeStorage(storage) {
  if (storage && storage.api && typeof storage.api.close === 'function') {
    storage.api.close();
  }
}

function getAction(req) {
  if (req.query && req.query.action) return String(req.query.action);
  return new URL(req.url || '/', 'http://localhost').searchParams.get('action') || '';
}

function getHeader(req, name) {
  const value = req.headers && req.headers[name.toLowerCase()];
  return Array.isArray(value) ? String(value[0] || '') : String(value || '');
}

async function readRequestBody(req, maxBytes) {
  if (req.body !== undefined && req.body !== null) {
    const body = Buffer.isBuffer(req.body)
      ? req.body
      : typeof req.body === 'string'
        ? Buffer.from(req.body)
        : Buffer.from(JSON.stringify(req.body));
    if (body.length > maxBytes) throw new UploadError(413, 'Upload request chunk is too large.');
    return body;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk);
    total += bytes.length;
    if (total > maxBytes) throw new UploadError(413, 'Upload request chunk is too large.');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, total);
}

function response(res, status, body) {
  return res.status(status).json(body);
}

export function createMegaUploadHandler(options = {}) {
  const config = options.config || (() => ({
    email: process.env.MEGA_EMAIL,
    password: process.env.MEGA_PASSWORD,
    totpSecret: process.env.MEGA_TOTP_SECRET,
    tokenSecret: process.env.MEGA_UPLOAD_TOKEN_SECRET
  }));
  const storageFactory = options.storageFactory || ((credentials) => new Storage(credentials));
  const authorize = options.authorize || (async (...args) => {
    const sales = await import('./sales.js');
    return sales.verifySalesMediaUploadAccess(...args);
  });
  const fetchImpl = options.fetch || globalThis.fetch;
  const now = options.now || Date.now;

  async function checkAccess(sessionToken, currentUserId, leadId, upload) {
    const { user } = await authorize(leadId, currentUserId, sessionToken);
    if (upload && String(upload.employeeId) !== String(user.id)) {
      throw new UploadError(403, 'Upload session does not match the active employee.');
    }
  }

  return async function megaUploadHandler(req, res) {
    if (req.method !== 'POST') return response(res, 405, { success: false, error: 'Method not allowed.' });
    const action = getAction(req);
    const cfg = typeof config === 'function' ? config() : config;

    try {
      const secret = getSecret(cfg);
      if (action === 'begin') {
        const bodyBytes = await readRequestBody(req, 32 * 1024);
        let body;
        try {
          body = JSON.parse(bodyBytes.toString('utf8'));
        } catch {
          throw new UploadError(400, 'Upload details are invalid.');
        }
        const { sessionToken, currentUserId, leadId } = body;
        const { user } = await authorize(leadId, currentUserId, sessionToken);
        const metadata = validateUploadMetadata(body);
        const storage = await openStorage(cfg, storageFactory);
        try {
          const upload = await storage.api.request({
            a: 'u',
            ssl: 2,
            s: metadata.sizeBytes,
            ms: 0,
            r: 0,
            e: 0,
            v: 2
          });
          const uploadUrl = new URL(String(upload.p || ''));
          if (uploadUrl.protocol !== 'https:') {
            throw new Error('MEGA returned an invalid upload target.');
          }
          const fileKey = randomBytes(24);
          const payload = {
            employeeId: String(user.id),
            leadId: String(leadId),
            category: metadata.category,
            fileName: metadata.fileName,
            mimeType: metadata.mimeType,
            sizeBytes: metadata.sizeBytes,
            uploadUrl: uploadUrl.href.replace(/\/$/, ''),
            fileKey: encode64(fileKey),
            offset: 0,
            macState: createMacState(fileKey),
            createdAt: now(),
            expiresAt: now() + TOKEN_TTL_MS
          };
          return response(res, 200, {
            success: true,
            uploadToken: encodeToken(payload, secret),
            chunkSize: getMegaUploadChunkSize(0, metadata.sizeBytes)
          });
        } finally {
          await closeStorage(storage);
        }
      }

      if (action === 'chunk') {
        const upload = decodeToken(getHeader(req, 'x-upload-session'), secret);
        const sessionToken = getHeader(req, 'x-kypas-session');
        const currentUserId = getHeader(req, 'x-kypas-user-id');
        await checkAccess(sessionToken, currentUserId, upload.leadId, upload);
        const bytes = await readRequestBody(req, MEGA_UPLOAD_MAX_CHUNK_SIZE);
        const expectedSize = getMegaUploadChunkSize(upload.offset, upload.sizeBytes);
        if (upload.offset < 0 || upload.offset >= upload.sizeBytes || bytes.length !== expectedSize) {
          throw new UploadError(400, 'Upload chunk size or position is invalid.');
        }
        const fileKey = Buffer.from(upload.fileKey, 'base64url');
        if (fileKey.length !== 24) throw new UploadError(400, 'Upload session is invalid or expired.');
        const ciphertext = encryptChunk(fileKey, upload.offset, bytes);
        const megaResponse = await fetchImpl(`${upload.uploadUrl}/${upload.offset}`, {
          method: 'POST',
          headers: { 'Content-Length': String(ciphertext.length) },
          body: ciphertext
        });
        if (!megaResponse || megaResponse.status !== 200) {
          throw new UploadError(502, 'MEGA could not receive this upload chunk.');
        }
        const hash = Buffer.from(await megaResponse.arrayBuffer());
        const responseErrorCode = hash.toString('utf8').trim();
        if (/^-\d+$/.test(responseErrorCode)) {
          throw new UploadError(502, `MEGA rejected the upload with error ${responseErrorCode}.`);
        }
        const nextOffset = upload.offset + bytes.length;
        if (nextOffset === upload.sizeBytes && hash.length === 0) {
          throw new UploadError(502, 'MEGA returned an empty completion response.');
        }
        if (nextOffset < upload.sizeBytes && hash.length !== 0) {
          throw new UploadError(502, 'MEGA returned an unexpected upload response.');
        }
        upload.macState = updateMacState(fileKey, upload.macState, bytes);
        upload.offset = nextOffset;
        if (hash.length) upload.megaHash = encode64(hash);
        return response(res, 200, {
          success: true,
          uploadToken: encodeToken(upload, secret),
          uploadedBytes: nextOffset,
          chunkSize: getMegaUploadChunkSize(nextOffset, upload.sizeBytes),
          complete: nextOffset === upload.sizeBytes
        });
      }

      if (action === 'resume') {
        const bodyBytes = await readRequestBody(req, 32 * 1024);
        let body;
        try {
          body = JSON.parse(bodyBytes.toString('utf8'));
        } catch {
          throw new UploadError(400, 'Upload resume request is invalid.');
        }
        const upload = decodeToken(body.uploadToken, secret);
        await checkAccess(body.sessionToken, body.currentUserId, body.leadId, upload);
        const metadata = validateUploadMetadata(body);
        if (
          String(body.leadId) !== upload.leadId ||
          metadata.category !== upload.category ||
          metadata.fileName !== upload.fileName ||
          metadata.mimeType !== upload.mimeType ||
          metadata.sizeBytes !== upload.sizeBytes
        ) {
          throw new UploadError(409, 'Selected file does not match the saved upload session.');
        }
        return response(res, 200, {
          success: true,
          uploadToken: body.uploadToken,
          uploadedBytes: upload.offset,
          chunkSize: getMegaUploadChunkSize(upload.offset, upload.sizeBytes)
        });
      }

      if (action === 'finalize') {
        const bodyBytes = await readRequestBody(req, 1024 * 1024);
        let body = {};
        if (bodyBytes.length) {
          try {
            body = JSON.parse(bodyBytes.toString('utf8'));
          } catch {
            throw new UploadError(400, 'Upload finalization request is invalid.');
          }
        }
        const upload = decodeToken(body.uploadToken, secret);
        const sessionToken = String(body.sessionToken || '');
        const currentUserId = String(body.currentUserId || '');
        const previewImage = decodePreviewImage(body.previewImageBase64);
        await checkAccess(sessionToken, currentUserId, upload.leadId, upload);
        if (upload.offset !== upload.sizeBytes || !upload.megaHash) {
          throw new UploadError(409, 'Upload is not complete yet.');
        }
        const fileKey = Buffer.from(upload.fileKey, 'base64url');
        const finalKey = mergeKeyAndMac(fileKey, finishMac(upload.macState, fileKey));
        const attributes = MutableFile.packAttributes({ n: upload.fileName });
        const attributeKey = Buffer.from(finalKey);
        for (let index = 0; index < 16; index += 1) {
          attributeKey[index] ^= attributeKey[16 + index];
        }
        const encryptedAttributes = aesCbc(attributeKey.subarray(0, 16), attributes);
        const storage = await openStorage(cfg, storageFactory);
        try {
          const storedKey = Buffer.from(finalKey);
          storage.aes.encryptECB(storedKey);
          const placed = await storage.api.request({
            a: 'p',
            t: storage.root.nodeId,
            n: [{
              h: upload.megaHash,
              t: 0,
              a: encode64(encryptedAttributes),
              k: encode64(storedKey)
            }]
          });
          const nodeId = placed && placed.f && placed.f[0] && placed.f[0].h;
          if (!nodeId) throw new Error('MEGA did not return the uploaded file handle.');
          let previewReady = false;
          let previewError = '';
          if (previewImage) {
            try {
              const file = storage._importFile(placed.f[0]);
              await file.uploadAttribute('thumbnail', previewImage);
              await file.uploadAttribute('preview', previewImage);
              previewReady = true;
            } catch (error) {
              previewError = error && error.message ? error.message : String(error);
              console.error('[MEGA preview attributes]', previewError);
            }
          }
          const publicHandle = await storage.api.request({ a: 'l', n: nodeId });
          if (typeof publicHandle !== 'string' || !publicHandle) {
            throw new Error('MEGA did not return a public file handle.');
          }
          const viewUrl = `https://mega.nz/file/${publicHandle}#${encode64(finalKey)}`;
          return response(res, 200, {
            success: true,
            viewUrl,
            fileName: upload.fileName,
            previewReady,
            previewWarning: previewError ? 'MEGA could not attach preview images to this file.' : ''
          });
        } finally {
          await closeStorage(storage);
        }
      }

      return response(res, 400, { success: false, error: 'Unknown upload action.' });
    } catch (error) {
      if (error instanceof UploadError) {
        return response(res, error.status, { success: false, error: error.message });
      }
      const message = error && error.message ? error.message : String(error);
      if (message.includes('[AUTH_EXPIRED]')) {
        return response(res, 401, { success: false, error: message });
      }
      if (message.includes('not found in your assigned queue') || message.includes('Access denied')) {
        return response(res, 403, { success: false, error: message });
      }
      console.error('[MEGA upload]', message);
      return response(res, 502, {
        success: false,
        error: 'MEGA upload failed. Check the MEGA account configuration and try again.'
      });
    }
  };
}
