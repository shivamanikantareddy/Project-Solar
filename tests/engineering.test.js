import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, beforeEach, test } from 'node:test';

const tables = {};
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const tableName = decodeURIComponent(url.pathname.split('/').pop() || '');
  const rows = tables[tableName];
  if (!rows) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: `Table ${tableName} not found` }));
    return;
  }
  if (req.method === 'HEAD') {
    res.writeHead(200, { 'Content-Range': `0-0/${rows.length}` });
    res.end();
    return;
  }
  const readBody = async () => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    return raw ? JSON.parse(raw) : {};
  };
  const matches = (row) => [...url.searchParams.entries()]
    .filter(([, value]) => value.startsWith('eq.'))
    .every(([key, value]) => String(row[key] ?? '') === value.slice(3));
  const send = (status, data, objectResponse = false) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    if (status === 204) res.end();
    else res.end(JSON.stringify(objectResponse ? (data[0] || {}) : data));
  };
  const wantsObject = String(req.headers.accept || '').includes('vnd.pgrst.object+json');

  if (req.method === 'GET') {
    const result = rows.filter(matches);
    if (wantsObject && result.length !== 1) {
      res.writeHead(406, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Expected one row' }));
      return;
    }
    send(200, result, wantsObject);
    return;
  }
  if (req.method === 'POST') {
    const body = await readBody();
    const inserted = Array.isArray(body) ? body : [body];
    rows.push(...inserted);
    send(201, inserted, wantsObject);
    return;
  }
  if (req.method === 'PATCH') {
    const patch = await readBody();
    const updated = rows.filter(matches);
    updated.forEach((row) => Object.assign(row, patch));
    send(200, updated, wantsObject);
    return;
  }
  if (req.method === 'DELETE') {
    tables[tableName] = rows.filter((row) => !matches(row));
    send(204, []);
    return;
  }
  res.writeHead(405, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ message: 'Method not allowed' }));
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
process.env.SUPABASE_URL = `http://127.0.0.1:${address.port}`;
process.env.SUPABASE_SERVICE_ROLE_KEY = 'engineering-test-service-key';

const {
  getEngineeringInitialPayload,
  updateEngineeringDeliverable,
  updateEngineeringAssignedTaskStatus
} = await import('../lib/engineering.js');

function resetTables() {
  tables.auth_sessions = [
    { token: 'quote-session', emp_id: 'quote-1', expires_at_ms: Date.now() + 60_000 },
    { token: 'design-session', emp_id: 'design-1', expires_at_ms: Date.now() + 60_000 }
  ];
  tables.Employees = [
    { id: 'quote-1', full_name: 'Quote One', role: 'quotation', is_active: true },
    { id: 'design-1', full_name: 'Design One', role: 'design', is_active: true },
    { id: 'sales-1', full_name: 'Sales One', role: 'sales', is_active: true }
  ];
  tables.Leads = [{
    id: 'lead-1',
    lead_code: 'LD-1',
    customer_name: 'Solar Customer',
    location: 'Kompally',
    assigned_sales_id: 'sales-1'
  }];
  tables.Site_Surveys = [{
    id: 'survey-1',
    lead_id: 'lead-1',
    selfie_url: 'https://mega.nz/file/example#key',
    system_type: 'On-Grid'
  }];
  tables.Task_Handovers = [
    { id: 'quote-task', lead_id: 'lead-1', task_type: 'Quotation', assigned_to_emp_id: 'quote-1', status: 'Pending' },
    { id: 'design-task', lead_id: 'lead-1', task_type: 'Design', assigned_to_emp_id: 'design-1', status: 'Pending' }
  ];
  tables.Assigned_Tasks = [];
}

beforeEach(resetTables);
after(() => new Promise((resolve, reject) => {
  server.close((error) => error ? reject(error) : resolve());
}));

test('engineering desk payload shows only tasks assigned to the signed-in desk employee', async () => {
  const payload = await getEngineeringInitialPayload('quote-1', 'quotation', true, 'quote-session');

  assert.equal(payload.success, true);
  assert.deepEqual(payload.tasks.map((task) => task.id), ['quote-task']);
  assert.equal(payload.tasks[0].lead.customer_name, 'Solar Customer');
  assert.equal(payload.tasks[0].latestSurvey.selfie_url, tables.Site_Surveys[0].selfie_url);
});

test('engineering employees can hand over a deliverable link but cannot update another desk task', async () => {
  const result = await updateEngineeringDeliverable({
    taskId: 'quote-task',
    role: 'quotation',
    status: 'Ready for Review',
    externalUrl: 'https://drive.google.com/file/d/example/view',
    remarks: 'Quotation ready'
  }, 'quote-1', 'quote-session');

  assert.equal(result.success, true);
  assert.equal(tables.Task_Handovers[0].status, 'Ready for Review');
  assert.equal(result.data.tasks[0].is_handed_over, true);

  await assert.rejects(
    updateEngineeringDeliverable({
      taskId: 'design-task',
      role: 'quotation',
      status: 'In Progress',
      externalUrl: ''
    }, 'quote-1', 'quote-session'),
    /not found in your assigned queue/i
  );
  assert.equal(tables.Task_Handovers[1].status, 'Pending');
});

test('deliverable handover requires an HTTPS link and assigned-task updates are owner-limited', async () => {
  await assert.rejects(
    updateEngineeringDeliverable({
      taskId: 'quote-task',
      role: 'quotation',
      status: 'Ready for Review',
      externalUrl: 'javascript:alert(1)'
    }, 'quote-1', 'quote-session'),
    /safe HTTPS/i
  );
  await assert.rejects(
    updateEngineeringAssignedTaskStatus('task-other', 'Completed', '', 'quote-1', 'quote-session'),
    /not found/i
  );
});
