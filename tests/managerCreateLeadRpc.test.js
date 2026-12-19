import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.SUPABASE_URL ||= 'http://127.0.0.1:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key';

const { default: rpcHandler } = await import('../api/rpc.js');

test('managerCreateLead is registered and requires a manager session', async () => {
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

  await rpcHandler({
    method: 'POST',
    body: { fn: 'managerCreateLead', args: [{}, '', ''] }
  }, response);

  assert.equal(statusCode, 500);
  assert.match(responseBody.error, /session has expired/i);
  assert.doesNotMatch(responseBody.error, /unknown rpc method/i);
});

test('getManagerLeadDetail is registered and requires a manager session', async () => {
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

  await rpcHandler({
    method: 'POST',
    body: { fn: 'getManagerLeadDetail', args: ['lead-test-id', false, ''] }
  }, response);

  assert.equal(statusCode, 500);
  assert.match(responseBody.error, /session has expired/i);
  assert.doesNotMatch(responseBody.error, /unknown rpc method/i);
});

test('getManagerEmployeeReport is registered and requires a manager session', async () => {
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

  await rpcHandler({
    method: 'POST',
    body: { fn: 'getManagerEmployeeReport', args: ['employee-test-id', 'monthly', 0, ''] }
  }, response);

  assert.equal(statusCode, 500);
  assert.match(responseBody.error, /session has expired/i);
  assert.doesNotMatch(responseBody.error, /unknown rpc method/i);
});

test('saveManagerEmployee is registered and requires a manager session', async () => {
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

  await rpcHandler({
    method: 'POST',
    body: { fn: 'saveManagerEmployee', args: [{ full_name: 'Employee', role: 'telecaller' }, '', ''] }
  }, response);

  assert.equal(statusCode, 500);
  assert.match(responseBody.error, /session has expired/i);
  assert.doesNotMatch(responseBody.error, /unknown rpc method/i);
});
