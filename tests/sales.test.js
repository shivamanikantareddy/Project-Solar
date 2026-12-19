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
process.env.SUPABASE_SERVICE_ROLE_KEY = 'sales-test-service-key';

const {
  getSalesFastPayload,
  submitSalesSiteSurvey,
  updateSalesLeadDetails,
  createSalesFieldLead,
  approveAndSendSalesDeliverable,
  reassignSalesDeliverableTask
} = await import('../lib/sales.js');

function resetTables() {
  tables.auth_sessions = [{
    token: 'sales-test-session',
    emp_id: 'sales-1',
    expires_at_ms: Date.now() + 60_000
  }];
  tables.Employees = [
    { id: 'sales-1', employee_code: 'S-1', full_name: 'Sales One', role: 'sales', is_active: true },
    { id: 'sales-2', employee_code: 'S-2', full_name: 'Sales Two', role: 'sales', is_active: true },
    { id: 'quote-1', employee_code: 'Q-1', full_name: 'Quotation One', role: 'quotation', is_active: true },
    { id: 'design-1', employee_code: 'D-1', full_name: 'Design One', role: 'design', is_active: true },
    { id: 'tc-1', employee_code: 'TC-1', full_name: 'Telecaller One', role: 'telecaller', is_active: true }
  ];
  tables.Leads = [
    {
      id: 'lead-own',
      lead_code: 'LD-OWN',
      customer_name: 'Assigned Customer',
      mobile_number: '9848012345',
      location: 'Kompally',
      monthly_electricity_bill: '₹1,500 - ₹3,000',
      lead_status: 'Site Visit Scheduled',
      assigned_sales_id: 'sales-1',
      assigned_telecaller_id: 'tc-1',
      next_followup_at: null,
      site_visit_at: '2026-12-20 10:00'
    },
    {
      id: 'lead-other',
      lead_code: 'LD-OTHER',
      customer_name: 'Other Customer',
      mobile_number: '9848012346',
      location: 'Medchal',
      lead_status: 'New',
      assigned_sales_id: 'sales-2'
    }
  ];
  tables.Site_Surveys = [{
    id: 'survey-own',
    lead_id: 'lead-own',
    roof_structure: 'RCC Flat Roof',
    system_type: 'On-Grid',
    connection_phase: 'Domestic (Single Phase)',
    recommended_kw: 5,
    selfie_url: 'https://drive.google.com/file/d/old-drive-selfie/view'
  }];
  tables.Task_Handovers = [];
  tables.Assigned_Tasks = [];
  tables.Interaction_Logs = [];
  tables.Disqualified_Leads = [{
    id: 'disq-existing',
    lead_code: 'LD-DISQ',
    customer_name: 'Existing Disqualified',
    mobile_number: '9848012347',
    status: 'Disqualified'
  }];
  tables.Archived_Leads = [];
}

beforeEach(resetTables);
after(() => new Promise((resolve, reject) => {
  server.close((error) => error ? reject(error) : resolve());
}));

test('Field Sales payload contains only assigned leads and their survey data', async () => {
  const state = await getSalesFastPayload('sales-1', true, 'sales-test-session');

  assert.equal(state.success, true);
  assert.deepEqual(state.leads.map((lead) => lead.id), ['lead-own']);
  assert.equal(state.surveysByLead['lead-own'].selfie_url, tables.Site_Surveys[0].selfie_url);
  assert.equal(state.metrics.myOwnedCount, 1);
});

test('Field Sales cannot update a lead outside their assigned queue', async () => {
  await assert.rejects(
    updateSalesLeadDetails('lead-other', { customer_name: 'Changed' }, 'sales-1', 'sales-test-session'),
    /not found in your assigned queue/i
  );
  assert.equal(tables.Leads.find((lead) => lead.id === 'lead-other').customer_name, 'Other Customer');
});

test('survey edits preserve old Drive media links and automatically route requested desk tasks', async () => {
  const result = await submitSalesSiteSurvey({
    lead_id: 'lead-own',
    survey_id: 'survey-own',
    roof_structure: 'RCC Flat Roof',
    system_type: 'On-Grid',
    connection_phase: 'Domestic (Single Phase)',
    recommended_kw: '5',
    panel_brand: 'Waaree',
    inverter_brand: 'Growatt',
    dispatch_tasks: ['Quotation', 'Design'],
    next_followup_at: ''
  }, 'sales-1', 'sales-test-session');

  assert.equal(result.success, true);
  assert.equal('completed_at' in result.survey, false);
  assert.equal(tables.Site_Surveys[0].selfie_url, 'https://drive.google.com/file/d/old-drive-selfie/view');
  assert.equal(tables.Task_Handovers.length, 2);
  assert.deepEqual(
    tables.Task_Handovers.map((task) => [task.task_type, task.assigned_to_emp_id]).sort(),
    [['Design', 'design-1'], ['Quotation', 'quote-1']]
  );
  assert.equal(tables.Leads[0].lead_status, 'Quote / Design Required');
});

test('new site surveys include an ID before insertion', async () => {
  tables.Site_Surveys = [];
  const result = await submitSalesSiteSurvey({
    lead_id: 'lead-own',
    roof_structure: 'RCC Flat Roof',
    system_type: 'On-Grid',
    connection_phase: 'Domestic (Single Phase)',
    recommended_kw: '5',
    dispatch_tasks: []
  }, 'sales-1', 'sales-test-session');

  assert.match(result.survey.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.equal(tables.Site_Surveys[0].id, result.survey.id);
});

test('Field Sales lead creation blocks disqualified duplicates', async () => {
  const result = await createSalesFieldLead({
    customer_name: 'Duplicate',
    mobile_number: '9848012347',
    location: 'Kompally',
    monthly_electricity_bill: '₹1,500 - ₹3,000'
  }, 'sales-1', 'sales-test-session');

  assert.equal(result.success, false);
  assert.equal(result.isDuplicate, true);
  assert.equal(tables.Leads.length, 2);
});

test('Field Sales-created leads are self-assigned and bills below ₹500 are disqualified', async () => {
  const active = await createSalesFieldLead({
    customer_name: 'New Field Lead',
    mobile_number: '9848012349',
    location: 'Kompally',
    monthly_electricity_bill: '₹1,500 - ₹3,000'
  }, 'sales-1', 'sales-test-session');
  assert.equal(active.lead.assigned_sales_id, 'sales-1');

  const disqualified = await createSalesFieldLead({
    customer_name: 'Low Bill Lead',
    mobile_number: '9848012350',
    location: 'Kompally',
    monthly_electricity_bill: '₹400'
  }, 'sales-1', 'sales-test-session');
  assert.equal(disqualified.disqualifiedLead.assigned_sales_id, 'sales-1');
  assert.equal(disqualified.disqualifiedLead.status, 'Disqualified');
  assert.equal(tables.Leads.some((lead) => lead.id === disqualified.disqualifiedLead.id), false);
});

test('Sales review actions only approve or revise deliverables marked ready for review', async () => {
  tables.Task_Handovers = [{
    id: 'quote-ready',
    lead_id: 'lead-own',
    task_type: 'Quotation',
    assigned_to_emp_id: 'quote-1',
    status: 'Ready for Review',
    external_url: 'https://drive.google.com/file/d/quote/view'
  }];
  const approved = await approveAndSendSalesDeliverable('quote-ready', 'sales-1', 'sales-test-session');
  assert.equal(approved.task.status, 'Approved');
  assert.equal(tables.Interaction_Logs[0].interaction_type, 'Deliverable Approval');

  tables.Task_Handovers[0].status = 'Pending';
  await assert.rejects(
    reassignSalesDeliverableTask('quote-ready', 'Please update the panel count.', 'sales-1', 'sales-test-session'),
    /only deliverables ready for Sales review/i
  );
  assert.equal(tables.Task_Handovers[0].status, 'Pending');
});
