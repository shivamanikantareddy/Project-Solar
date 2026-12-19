import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.SUPABASE_URL ||= 'http://127.0.0.1:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key';

const { default: rpcHandler } = await import('../api/rpc.js');

test('telecaller RPC methods are registered and require an authenticated telecaller session', async () => {
  const methods = [
    ['getTelecallerInitialPayload', ['', false, '']],
    ['syncTelecallerPortalData', ['', '', '']],
    ['telecallerUpdateAssignedTask', ['task-1', 'In Progress', '', '', '']],
    ['telecallerTransferLead', ['lead-1', 'telecaller-2', '', '', '']],
    ['telecallerLogCall', [{ lead_id: 'lead-1' }, '', '']],
    ['telecallerCreateLead', [{}, '', '']],
    ['telecallerUpdateLead', ['lead-1', {}, '', '']],
    ['telecallerArchiveLead', ['lead-1', 'Duplicate', '', '']],
    ['telecallerBulkImport', [[{}], '', '']],
    ['telecallerRequalifyLead', ['disqualified-1', {}, '', '']],
    ['telecallerUpdateDisqualifiedLead', ['disqualified-1', {}, '', '']]
  ];

  for (const [fn, args] of methods) {
    let statusCode = 0;
    let responseBody;
    const response = {
      status(code) {
        statusCode = code;
        return this;
      },
      json(body) {
        responseBody = body;
        return this;
      }
    };

    await rpcHandler({ method: 'POST', body: { fn, args } }, response);

    assert.equal(statusCode, 500, `${fn} should reject missing sessions`);
    assert.match(responseBody.error, /session has expired/i, `${fn} should require authentication`);
    assert.doesNotMatch(responseBody.error, /unknown rpc method/i, `${fn} should be registered`);
  }
});
