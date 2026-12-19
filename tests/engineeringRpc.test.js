import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.SUPABASE_URL ||= 'http://127.0.0.1:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key';

const { default: rpcHandler } = await import('../api/rpc.js');

test('Quotation and Design handoff RPCs are registered and require an authenticated desk session', async () => {
  const methods = [
    ['getEngineeringInitialPayload', ['', 'quotation', true, '']],
    ['syncEngineeringPortalData', ['', 'design', '', '']],
    ['updateEngineeringAssignedTaskStatus', ['task-1', 'Completed', '', '', '']],
    ['updateEngineeringDeliverable', [{ role: 'quotation', taskId: 'task-1' }, '', '']]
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
