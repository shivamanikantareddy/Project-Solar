import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.SUPABASE_URL ||= 'http://127.0.0.1:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key';

const { default: rpcHandler } = await import('../api/rpc.js');

test('Field Sales RPC methods are registered and require an authenticated sales session', async () => {
  const methods = [
    ['getSalesFastPayload', ['', false, '']],
    ['syncSalesPortalData', ['', '', '']],
    ['getSalesLeadLogs', ['lead-1', false, '']],
    ['salesUpdateAssignedTask', ['task-1', 'In Progress', '', '', '']],
    ['updateSalesInlineLoanStatus', ['lead-1', 'Sanctioned', '', '']],
    ['approveAndSendSalesDeliverable', ['task-1', '', '']],
    ['reassignSalesDeliverableTask', ['task-1', 'Revise', '', '']],
    ['submitSalesSiteSurvey', [{ lead_id: 'lead-1' }, '', '']],
    ['attachSalesSurveyMedia', ['survey-1', 'lead-1', {}, '', '']],
    ['updateSalesDealAndLoan', [{ lead_id: 'lead-1' }, '', '']],
    ['updateSalesLeadDetails', ['lead-1', {}, '', '']],
    ['archiveSalesLead', ['lead-1', 'Duplicate', '', '']],
    ['createSalesFieldLead', [{}, '', '']]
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
