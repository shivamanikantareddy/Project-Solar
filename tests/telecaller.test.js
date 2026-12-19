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

  const requestBody = async () => {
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
    const body = await requestBody();
    const inserted = Array.isArray(body) ? body : [body];
    rows.push(...inserted);
    send(201, inserted, wantsObject);
    return;
  }
  if (req.method === 'PATCH') {
    const patch = await requestBody();
    const updated = rows.filter(matches);
    updated.forEach((row) => Object.assign(row, patch));
    send(200, updated, wantsObject);
    return;
  }
  if (req.method === 'DELETE') {
    const removed = rows.filter(matches);
    tables[tableName] = rows.filter((row) => !matches(row));
    send(204, removed);
    return;
  }
  res.writeHead(405, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ message: 'Method not allowed' }));
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
process.env.SUPABASE_URL = `http://127.0.0.1:${address.port}`;
process.env.SUPABASE_SERVICE_ROLE_KEY = 'telecaller-test-service-key';

const {
  getTelecallerInitialPayload,
  telecallerArchiveLead,
  telecallerBulkImport,
  telecallerCreateLead,
  telecallerLogCall,
  telecallerRequalifyLead,
  telecallerTransferLead,
  telecallerUpdateAssignedTask,
  telecallerUpdateDisqualifiedLead,
  telecallerUpdateLead,
  normalizeMobile,
  parseBillAmount,
  territoryMatches
} = await import('../lib/telecaller.js');
const { todayDateStrIST } = await import('../lib/db.js');

function resetTables() {
  tables.auth_sessions = [{
    token: 'telecaller-test-session',
    emp_id: 'tc-1',
    expires_at_ms: Date.now() + 60_000
  }];
  tables.Employees = [
    { id: 'tc-1', employee_code: 'TC-1', full_name: 'Telecaller One', role: 'telecaller', is_active: true },
    { id: 'tc-2', employee_code: 'TC-2', full_name: 'Telecaller Two', role: 'telecaller', is_active: true },
    { id: 'sales-1', employee_code: 'S-1', full_name: 'Sales One', role: 'sales', assigned_territories: 'Kompally; Medchal', is_active: true }
  ];
  tables.Leads = [
    {
      id: 'lead-own',
      lead_code: 'LD-OWN',
      customer_name: 'Assigned Customer',
      mobile_number: '9848012345',
      location: 'Kompally',
      monthly_electricity_bill: '₹1,500 - ₹3,000',
      lead_status: 'New',
      assigned_telecaller_id: 'tc-1',
      assigned_sales_id: null
    },
    {
      id: 'lead-other',
      lead_code: 'LD-OTHER',
      customer_name: 'Other Customer',
      mobile_number: '9848012346',
      location: 'Medchal',
      lead_status: 'New',
      assigned_telecaller_id: 'tc-2',
      assigned_sales_id: null
    }
  ];
  tables.Interaction_Logs = [];
  tables.Disqualified_Leads = [{
    id: 'disq-own',
    lead_code: 'LD-DISQ',
    customer_name: 'Disqualified Customer',
    mobile_number: '9848012347',
    location: 'Kompally',
    monthly_electricity_bill: 'Below ₹500',
    disqualification_reason: 'Low bill',
    status: 'Disqualified',
    assigned_telecaller_id: 'tc-1'
  }, {
    id: 'disq-other',
    customer_name: 'Other Disqualified Customer',
    mobile_number: '9848012348',
    status: 'Disqualified',
    assigned_telecaller_id: 'tc-2'
  }];
  tables.Assigned_Tasks = [{
    id: 'task-own',
    task_title: 'Call customer',
    status: 'Pending',
    assigned_to_emp_id: 'tc-1'
  }];
  tables.Site_Surveys = [];
  tables.Archived_Leads = [];
}

beforeEach(resetTables);
after(() => new Promise((resolve, reject) => {
  server.close((error) => error ? reject(error) : resolve());
}));

test('telecaller payload includes only owned leads, disqualified leads, and tasks', async () => {
  const state = await getTelecallerInitialPayload('tc-1', true, 'telecaller-test-session');

  assert.equal(state.success, true);
  assert.deepEqual(state.leads.map((lead) => lead.id), ['lead-own']);
  assert.deepEqual(state.assignedDisqualifiedLeads.map((lead) => lead.id), ['disq-own']);
  assert.deepEqual(state.assignedTasks.map((task) => task.id), ['task-own']);
  assert.deepEqual(state.salesReps.map((employee) => employee.id), ['sales-1']);
});

test('telecaller queue prioritizes overdue and due follow-ups before unscheduled leads', async () => {
  const ownedLead = (id, fields = {}) => ({
    id,
    lead_code: id,
    customer_name: id,
    lead_status: 'Contacted',
    assigned_telecaller_id: 'tc-1',
    assigned_sales_id: null,
    ...fields
  });
  tables.Leads = [
    ownedLead('new-no-followup', { lead_status: 'New' }),
    ownedLead('future', { next_followup_at: '2999-01-01 10:00' }),
    ownedLead('due-today', { next_followup_at: `${todayDateStrIST()} 10:00` }),
    ownedLead('overdue-newer', { next_followup_at: '2000-01-02 10:00' }),
    ownedLead('overdue-older', { next_followup_at: '2000-01-01 10:00' }),
    ownedLead('site-visit', { lead_status: 'Site Visit Scheduled', assigned_sales_id: 'sales-1' }),
    ownedLead('closed', { lead_status: 'Won', next_followup_at: '1999-01-01 10:00' })
  ];

  const state = await getTelecallerInitialPayload('tc-1', true, 'telecaller-test-session');

  assert.deepEqual(state.leads.map((lead) => lead.id), [
    'overdue-older',
    'overdue-newer',
    'due-today',
    'future',
    'new-no-followup',
    'site-visit',
    'closed'
  ]);
});

test('call logging schedules a site visit and auto-assigns a matching sales territory', async () => {
  const result = await telecallerLogCall({
    lead_id: 'lead-own',
    outcome: 'Site Visit Scheduled',
    new_status: 'Site Visit Scheduled',
    site_visit_at: '2026-12-20 10:00',
    assigned_sales_id: '',
    next_followup_at: '',
    remarks: 'Customer confirmed a site visit.'
  }, 'tc-1', 'telecaller-test-session');

  assert.equal(result.success, true);
  assert.equal(result.lead.assigned_sales_id, 'sales-1');
  assert.equal(result.lead.site_visit_at, '2026-12-20 10:00');
  assert.equal(tables.Interaction_Logs.length, 1);
  assert.equal(tables.Interaction_Logs[0].interaction_type, 'Call');
});

test('lead creation routes bills below ₹500 to disqualified and blocks duplicates there', async () => {
  const payload = {
    customer_name: 'Low Bill Customer',
    mobile_number: '9848012349',
    location: 'Kompally',
    monthly_electricity_bill: 'Below ₹500'
  };
  const created = await telecallerCreateLead(payload, 'tc-1', 'telecaller-test-session');

  assert.equal(created.success, true);
  assert.equal(created.disqualifiedLead.status, 'Disqualified');
  assert.equal(tables.Disqualified_Leads.at(-1).assigned_telecaller_id, 'tc-1');

  const duplicate = await telecallerCreateLead(payload, 'tc-1', 'telecaller-test-session');
  assert.equal(duplicate.success, false);
  assert.equal(duplicate.isDuplicate, true);
});

test('telecaller cannot edit a lead assigned to another employee', async () => {
  await assert.rejects(
    telecallerUpdateLead('lead-other', { customer_name: 'Changed Name' }, 'tc-1', 'telecaller-test-session'),
    /not found in your assigned queue/i
  );
});

test('telecaller can transfer an owned lead while retaining the interaction history', async () => {
  const result = await telecallerTransferLead('lead-own', 'tc-2', 'Territory handoff', 'tc-1', 'telecaller-test-session');

  assert.equal(result.success, true);
  assert.equal(tables.Leads.find((lead) => lead.id === 'lead-own').assigned_telecaller_id, 'tc-2');
  assert.equal(tables.Interaction_Logs[0].interaction_type, 'Transfer');
  assert.equal(tables.Interaction_Logs[0].remarks, 'Territory handoff');
});

test('task status updates are limited to the telecaller assigned to that task', async () => {
  const result = await telecallerUpdateAssignedTask('task-own', 'In Progress', '', 'tc-1', 'telecaller-test-session');
  assert.equal(result.task.status, 'In Progress');

  await assert.rejects(
    telecallerUpdateAssignedTask('task-other', 'Completed', '', 'tc-1', 'telecaller-test-session'),
    /not found/i
  );
});

test('bulk import partially succeeds, skips active/disqualified duplicates, and reports row failures', async () => {
  const result = await telecallerBulkImport([
    {
      customer_name: 'Imported Customer',
      mobile_number: '9848012350',
      location: 'Kompally',
      monthly_electricity_bill: '₹1,500 - ₹3,000'
    },
    {
      customer_name: 'Duplicate Customer',
      mobile_number: '9848012347',
      location: 'Kompally',
      monthly_electricity_bill: '₹1,500'
    },
    {
      customer_name: 'x'.repeat(161),
      mobile_number: '9848012351',
      location: 'Kompally',
      monthly_electricity_bill: '₹1,500'
    }
  ], 'tc-1', 'telecaller-test-session');

  assert.equal(result.success, true);
  assert.equal(result.insertedCount, 1);
  assert.equal(result.duplicateCount, 1);
  assert.equal(result.failedCount, 1);
  assert.equal(result.errors[0].row, 3);
});

test('requalification promotes an owned disqualified lead and records the status', async () => {
  const result = await telecallerRequalifyLead('disq-own', {
    customer_name: 'Disqualified Customer',
    mobile_number: '9848012347',
    location: 'Kompally',
    monthly_electricity_bill: '₹1,200',
    lead_status: 'Contacted',
    remarks: 'Confirmed bill and interest.'
  }, 'tc-1', 'telecaller-test-session');

  assert.equal(result.success, true);
  assert.equal(result.lead.id, 'disq-own');
  assert.equal(result.disqualifiedLead.status, 'Re-Qualified');
  assert.equal(tables.Leads.find((lead) => lead.id === 'disq-own').lead_status, 'Contacted');
});

test('telecaller can archive an owned lead and update assigned disqualified notes', async () => {
  const noteResult = await telecallerUpdateDisqualifiedLead('disq-own', {
    customer_name: 'Disqualified Customer',
    mobile_number: '9848012347',
    location: 'Kompally',
    monthly_electricity_bill: 'Below ₹500',
    status: 'Called - Still Unqualified',
    notes: 'Customer is not ready.'
  }, 'tc-1', 'telecaller-test-session');
  assert.equal(noteResult.disqualifiedLead.notes, 'Customer is not ready.');

  const archiveResult = await telecallerArchiveLead('lead-own', 'Duplicate', 'tc-1', 'telecaller-test-session');
  assert.equal(archiveResult.archivedLeadId, 'lead-own');
  assert.equal(tables.Leads.some((lead) => lead.id === 'lead-own'), false);
  assert.equal(tables.Archived_Leads[0].archived_reason, 'Duplicate');
});

test('phone normalization, bill thresholds, and territory matching follow the selected rules', () => {
  assert.equal(normalizeMobile('+91 98480 12345'), '9848012345');
  assert.equal(parseBillAmount('Below ₹500'), 499);
  assert.equal(parseBillAmount('₹500 - ₹1,500'), 1500);
  assert.equal(territoryMatches('Kompally, Hyderabad', 'Kompally;Medchal'), true);
  assert.equal(territoryMatches('Gachibowli', 'Kompally;Medchal'), false);
});
