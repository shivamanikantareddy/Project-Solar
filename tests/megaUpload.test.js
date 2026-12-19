import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encrypt } from 'megajs';
import {
  createMegaUploadHandler,
  createMegaUploadMacState,
  encryptMegaUploadChunk,
  finishMegaUploadFileKey,
  generateMegaTotp,
  getMegaUploadChunkSize,
  updateMegaUploadMacState
} from '../lib/mega-upload.js';

function collectReferenceEncryption(key, data) {
  return new Promise((resolve, reject) => {
    const stream = encrypt(key);
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on('error', reject);
    stream.on('end', () => resolve({
      ciphertext: Buffer.concat(chunks),
      fileKey: Buffer.from(stream.key)
    }));
    stream.end(data);
  });
}

function createResponse() {
  return {
    statusCode: 0,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(value) {
      this.body = value;
      return this;
    }
  };
}

function createFakeMega(uploadResponse = Buffer.from('12345678')) {
  const requests = [];
  const uploads = [];
  const uploadedAttributes = [];
  const storage = {
    ready: Promise.resolve(),
    root: { nodeId: 'root-handle' },
    aes: { encryptECB: (value) => value },
    _importFile: (node) => ({
      node,
      uploadAttribute: async (type, data) => uploadedAttributes.push({ type, data: Buffer.from(data) })
    }),
    api: {
      close() {},
      async request(value) {
        requests.push(value);
        if (value.a === 'u') return { p: 'https://upload.mega.test/session' };
        if (value.a === 'p') return { f: [{ h: 'file-node' }] };
        if (value.a === 'l') return 'public-handle';
        throw new Error(`Unexpected MEGA API action: ${value.a}`);
      }
    }
  };
  const handler = createMegaUploadHandler({
    config: {
      email: 'sales@example.test',
      password: 'not-a-real-password',
      tokenSecret: 'test-secret-with-more-than-thirty-two-characters'
    },
    storageFactory: () => storage,
    authorize: async (leadId, currentUserId, sessionToken) => {
      if (sessionToken !== 'valid-sales-session' || currentUserId !== 'sales-1' || leadId !== 'lead-1') {
        throw new Error('Lead not found in your assigned queue.');
      }
      return { user: { id: 'sales-1' }, lead: { id: 'lead-1' } };
    },
    fetch: async (url, options) => {
      uploads.push({ url, options });
      return {
        status: 200,
        arrayBuffer: async () => typeof uploadResponse === 'function'
          ? uploadResponse(url, options)
          : uploadResponse
      };
    }
  });
  return { handler, requests, uploads, uploadedAttributes };
}

async function call(handler, action, body, headers = {}) {
  const req = {
    method: 'POST',
    query: { action },
    headers
  };
  if (Buffer.isBuffer(body)) {
    req[Symbol.asyncIterator] = async function* () {
      yield body;
    };
  } else {
    req.body = Buffer.from(JSON.stringify(body || {}));
  }
  const res = createResponse();
  await handler(req, res);
  return res;
}

test('MEGA chunk crypto matches the client protocol across resumed chunks', async () => {
  const key = Buffer.from(Array.from({ length: 24 }, (_, index) => index + 1));
  const firstChunkSize = 4 * 1024 * 1024;
  const plaintext = Buffer.alloc(firstChunkSize + 64);
  for (let index = 0; index < plaintext.length; index += 1) plaintext[index] = index % 251;

  const expected = await collectReferenceEncryption(key, Buffer.from(plaintext));
  const firstChunk = plaintext.subarray(0, firstChunkSize);
  const secondChunk = plaintext.subarray(firstChunkSize);
  let state = createMegaUploadMacState(key);
  const firstCiphertext = encryptMegaUploadChunk(key, 0, firstChunk);
  state = updateMegaUploadMacState(key, state, firstChunk);
  const secondCiphertext = encryptMegaUploadChunk(key, firstChunk.length, secondChunk);
  state = updateMegaUploadMacState(key, state, secondChunk);

  assert.equal(Buffer.concat([firstCiphertext, secondCiphertext]).equals(expected.ciphertext), true);
  assert.equal(finishMegaUploadFileKey(key, state).equals(expected.fileKey), true);
});

test('MEGA optional two-factor login code follows the TOTP standard', () => {
  assert.equal(generateMegaTotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59000), '287082');
});

test('MEGA uploader authorizes, uploads, finalizes, and returns a share link', async () => {
  const { handler, requests, uploads } = createFakeMega();
  const started = await call(handler, 'begin', {
    sessionToken: 'valid-sales-session',
    currentUserId: 'sales-1',
    leadId: 'lead-1',
    category: 'video_360',
    fileName: 'site-360.mp4',
    mimeType: 'video/mp4',
    sizeBytes: 16
  });

  assert.equal(started.statusCode, 200);
  assert.equal(started.body.success, true);

  const resumed = await call(handler, 'resume', {
    uploadToken: started.body.uploadToken,
    sessionToken: 'valid-sales-session',
    currentUserId: 'sales-1',
    leadId: 'lead-1',
    category: 'video_360',
    fileName: 'site-360.mp4',
    mimeType: 'video/mp4',
    sizeBytes: 16
  });
  assert.equal(resumed.statusCode, 200);
  assert.equal(resumed.body.uploadedBytes, 0);

  const chunk = await call(handler, 'chunk', Buffer.alloc(16, 7), {
    'x-upload-session': resumed.body.uploadToken,
    'x-kypas-session': 'valid-sales-session',
    'x-kypas-user-id': 'sales-1'
  });
  assert.equal(chunk.statusCode, 200);
  assert.equal(chunk.body.complete, true);
  assert.equal(chunk.body.chunkSize, 0);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].url, 'https://upload.mega.test/session/0');
  assert.equal(uploads[0].options.body.length, 16);

  const resumedAfterChunk = await call(handler, 'resume', {
    uploadToken: chunk.body.uploadToken,
    sessionToken: 'valid-sales-session',
    currentUserId: 'sales-1',
    leadId: 'lead-1',
    category: 'video_360',
    fileName: 'site-360.mp4',
    mimeType: 'video/mp4',
    sizeBytes: 16
  });
  assert.equal(resumedAfterChunk.statusCode, 200);
  assert.equal(resumedAfterChunk.body.uploadedBytes, 16);

  const finalized = await call(handler, 'finalize', {
    uploadToken: resumedAfterChunk.body.uploadToken,
    sessionToken: 'valid-sales-session',
    currentUserId: 'sales-1'
  });
  assert.equal(finalized.statusCode, 200);
  assert.equal(finalized.body.success, true);
  assert.match(finalized.body.viewUrl, /^https:\/\/mega\.nz\/file\/public-handle#[A-Za-z0-9_-]{43}$/);
  assert.equal(finalized.body.fileName, 'site-360.mp4');
  assert.deepEqual(requests.map((request) => request.a), ['u', 'p', 'l']);
  assert.equal(requests[1].t, 'root-handle');
});

test('MEGA uploader surfaces numeric upload endpoint errors', async () => {
  const { handler } = createFakeMega(Buffer.from('-3'));
  const started = await call(handler, 'begin', {
    sessionToken: 'valid-sales-session',
    currentUserId: 'sales-1',
    leadId: 'lead-1',
    category: 'selfie',
    fileName: 'selfie.jpg',
    mimeType: 'image/jpeg',
    sizeBytes: 16
  });
  const chunk = await call(handler, 'chunk', Buffer.alloc(16, 7), {
    'x-upload-session': started.body.uploadToken,
    'x-kypas-session': 'valid-sales-session',
    'x-kypas-user-id': 'sales-1'
  });

  assert.equal(chunk.statusCode, 502);
  assert.equal(chunk.body.error, 'MEGA rejected the upload with error -3.');
});

test('MEGA uploader accepts a non-empty binary completion response', async () => {
  const hashResponse = Buffer.from(Array.from({ length: 36 }, (_, index) => index));
  const { handler, requests } = createFakeMega(hashResponse);
  const started = await call(handler, 'begin', {
    sessionToken: 'valid-sales-session',
    currentUserId: 'sales-1',
    leadId: 'lead-1',
    category: 'selfie',
    fileName: 'selfie.jpg',
    mimeType: 'image/jpeg',
    sizeBytes: 16
  });
  const chunk = await call(handler, 'chunk', Buffer.alloc(16, 7), {
    'x-upload-session': started.body.uploadToken,
    'x-kypas-session': 'valid-sales-session',
    'x-kypas-user-id': 'sales-1'
  });

  assert.equal(chunk.statusCode, 200);
  assert.equal(chunk.body.complete, true);
  const finalized = await call(handler, 'finalize', {
    uploadToken: chunk.body.uploadToken,
    sessionToken: 'valid-sales-session',
    currentUserId: 'sales-1'
  });
  assert.equal(finalized.statusCode, 200);
  assert.equal(requests[1].n[0].h, hashResponse.toString('base64url'));
});

test('MEGA uploader attaches thumbnail and preview attributes when supplied', async () => {
  const { handler, uploadedAttributes } = createFakeMega();
  const started = await call(handler, 'begin', {
    sessionToken: 'valid-sales-session',
    currentUserId: 'sales-1',
    leadId: 'lead-1',
    category: 'selfie',
    fileName: 'selfie.jpg',
    mimeType: 'image/jpeg',
    sizeBytes: 16
  });
  const chunk = await call(handler, 'chunk', Buffer.alloc(16, 7), {
    'x-upload-session': started.body.uploadToken,
    'x-kypas-session': 'valid-sales-session',
    'x-kypas-user-id': 'sales-1'
  });
  const previewImage = Buffer.alloc(40 * 1024, 0x01);
  previewImage.set([0xff, 0xd8, 0xff]);
  const finalizePayload = {
    uploadToken: chunk.body.uploadToken,
    sessionToken: 'valid-sales-session',
    currentUserId: 'sales-1',
    previewImageBase64: previewImage.toString('base64')
  };
  assert.ok(Buffer.byteLength(JSON.stringify(finalizePayload)) > 32 * 1024);
  const finalized = await call(handler, 'finalize', finalizePayload);

  assert.equal(finalized.statusCode, 200);
  assert.equal(finalized.body.previewReady, true);
  assert.deepEqual(uploadedAttributes.map((attribute) => attribute.type), ['thumbnail', 'preview']);
  assert.ok(uploadedAttributes.every((attribute) => attribute.data.equals(previewImage)));
});

test('MEGA uploader rejects leads outside the sales employee queue', async () => {
  const { handler, requests } = createFakeMega();
  const result = await call(handler, 'begin', {
    sessionToken: 'wrong-session',
    currentUserId: 'sales-1',
    leadId: 'lead-other',
    category: 'selfie',
    fileName: 'selfie.jpg',
    mimeType: 'image/jpeg',
    sizeBytes: 10
  });

  assert.equal(result.statusCode, 403);
  assert.equal(result.body.success, false);
  assert.equal(requests.length, 0);
});

test('MEGA uploader rejects oversized or unsupported media before opening an account session', async () => {
  const { handler, requests } = createFakeMega();
  const result = await call(handler, 'begin', {
    sessionToken: 'valid-sales-session',
    currentUserId: 'sales-1',
    leadId: 'lead-1',
    category: 'video_360',
    fileName: 'site.exe',
    mimeType: 'application/octet-stream',
    sizeBytes: 150 * 1024 * 1024 + 1
  });

  assert.equal(result.statusCode, 400);
  assert.equal(result.body.success, false);
  assert.equal(requests.length, 0);
});

test('MEGA uploader accepts the 150 MB video limit and returns bounded chunk settings', async () => {
  const { handler, requests } = createFakeMega();
  const sizeBytes = 150 * 1024 * 1024;
  const result = await call(handler, 'begin', {
    sessionToken: 'valid-sales-session',
    currentUserId: 'sales-1',
    leadId: 'lead-1',
    category: 'video_360',
    fileName: 'site-360.mp4',
    mimeType: 'video/mp4',
    sizeBytes
  });

  assert.equal(result.statusCode, 200);
  assert.equal(result.body.chunkSize, 128 * 1024);
  assert.throws(() => getMegaUploadChunkSize(1024 * 1024, sizeBytes), /Upload position is invalid/);
  let offset = 0;
  let chunkCount = 0;
  while (offset < sizeBytes) {
    const chunkSize = getMegaUploadChunkSize(offset, sizeBytes);
    assert.ok(chunkSize > 0 && chunkSize <= 1024 * 1024);
    offset += chunkSize;
    chunkCount += 1;
  }
  assert.equal(chunkCount, 154);
  assert.equal(requests[0].s, sizeBytes);
});

test('MEGA uploader finalizes a large video with a growing upload token', async () => {
  const sizeBytes = 20 * 1024 * 1024;
  const { handler } = createFakeMega((url, options) => {
    const offset = Number(new URL(url).pathname.split('/').pop());
    return offset + options.body.length === sizeBytes
      ? Buffer.alloc(36, 7)
      : Buffer.alloc(0);
  });
  const started = await call(handler, 'begin', {
    sessionToken: 'valid-sales-session',
    currentUserId: 'sales-1',
    leadId: 'lead-1',
    category: 'video_360',
    fileName: 'site-360.mp4',
    mimeType: 'video/mp4',
    sizeBytes
  });

  let uploadToken = started.body.uploadToken;
  let offset = 0;
  while (offset < sizeBytes) {
    const chunkSize = getMegaUploadChunkSize(offset, sizeBytes);
    const result = await call(handler, 'chunk', Buffer.alloc(chunkSize, 7), {
      'x-upload-session': uploadToken,
      'x-kypas-session': 'valid-sales-session',
      'x-kypas-user-id': 'sales-1'
    });
    assert.equal(result.statusCode, 200);
    uploadToken = result.body.uploadToken;
    offset = result.body.uploadedBytes;
  }

  const finalizePayload = {
    uploadToken,
    sessionToken: 'valid-sales-session',
    currentUserId: 'sales-1'
  };
  assert.ok(Buffer.byteLength(JSON.stringify(finalizePayload)) > 1024);
  const finalized = await call(handler, 'finalize', finalizePayload);
  assert.equal(finalized.statusCode, 200);
  assert.equal(finalized.body.success, true);
});
