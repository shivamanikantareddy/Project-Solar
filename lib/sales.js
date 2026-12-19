import { createHash, randomUUID } from 'node:crypto';
import {
  isEmployeeActive,
  requireKypasSession,
  sanitizeEmployee
} from './auth.js';
import {
  deleteRecordById,
  getTableData,
  insertRecord,
  nowIST,
  todayDateStrIST,
  updateRecordById
} from './db.js';

const LEAD_STATUSES = new Set([
  'New',
  'Contacted',
  'Follow-up',
  'Interested',
  'Site Visit Scheduled',
  'Quotation Required',
  'Design Required',
  'Quote / Design Required',
  'Negotiation',
  'Won',
  'Lost'
]);
const LOAN_STATUSES = new Set([
  'KYC & Electricity Bill Collected',
  'Jansamarth / Bank Login Done',
  'Loan Sanctioned',
  'First Tranche Disbursed',
  'Not Applicable (Self-Funded)'
]);
const SURVEY_FIELDS = [
  'gps_coordinates',
  'maps_location_url',
  'roof_structure',
  'system_type',
  'connection_phase',
  'recommended_kw',
  'panel_brand',
  'inverter_brand',
  'inverter_phase',
  'structure_type',
  'structure_height',
  'building_height',
  'dc_cable_meters',
  'ac_cable_meters',
  'earthing_cable_meters',
  'cables_required',
  'selfie_url',
  'inverter_photo_url',
  'earthing_photo_url',
  'dimensions_photo_url',
  'other_photos',
  'video_url',
  'notes'
];
const MEDIA_FIELDS = new Set([
  'selfie_url',
  'inverter_photo_url',
  'earthing_photo_url',
  'dimensions_photo_url',
  'other_photos',
  'video_url'
]);

function cleanText(value, label, maxLength, required = false) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > maxLength) throw new Error(`${label} must be ${maxLength} characters or fewer.`);
  if (required && !text) throw new Error(`${label} is required.`);
  return text;
}

function assertPayload(payload, label) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error(`${label} are required.`);
  }
}

function normalizeMobile(value) {
  let digits = String(value ?? '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? digits : '';
}

function normalizeMobileKey(value) {
  return normalizeMobile(value) || String(value ?? '').replace(/\D/g, '');
}

function parseBillAmount(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (/\bbelow\b|</.test(raw)) return 499;
  if (/\babove\b|>/.test(raw)) {
    const above = raw.match(/[\d,]+(?:\.\d+)?/);
    return above ? Number(above[0].replace(/,/g, '')) + 1 : null;
  }
  const values = (raw.replace(/,/g, '').match(/\d+(?:\.\d+)?/g) || [])
    .map(Number)
    .filter(Number.isFinite);
  return values.length ? Math.max(...values) : null;
}

function validateDateTime(value, label, required = false) {
  const text = cleanText(value, label, 32);
  if (!text && !required) return '';
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?)?$/);
  if (!match) throw new Error(`${label} must use YYYY-MM-DD HH:mm format.`);
  const [, year, month, day] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (
    date.getUTCFullYear() !== Number(year) ||
    date.getUTCMonth() !== Number(month) - 1 ||
    date.getUTCDate() !== Number(day)
  ) {
    throw new Error(`${label} is invalid.`);
  }
  if (required && !match[4]) throw new Error(`${label} time is required.`);
  return text.replace('T', ' ');
}

async function requireSales(sessionToken, currentUserId = '') {
  const user = await requireKypasSession(sessionToken, ['sales']);
  const requestedId = String(currentUserId || '').trim();
  if (requestedId && requestedId !== String(user.id || '').trim()) {
    throw new Error('The active session does not match this field sales employee.');
  }
  return user;
}

export async function verifySalesMediaUploadAccess(leadId, currentUserId = '', sessionToken = '') {
  const user = await requireSales(sessionToken, currentUserId);
  const lead = await getOwnedSalesLead(leadId, user);
  return { user, lead };
}

function createLeadCode(id, date = new Date()) {
  return `LD-${todayDateStrIST(date).replace(/-/g, '')}-${id.slice(0, 8).toUpperCase()}`;
}

function makeInteractionLog(lead, user, fields = {}) {
  return {
    id: randomUUID(),
    lead_id: lead.id,
    lead_code: lead.lead_code || '',
    employee_id: user.id,
    employee_name: user.full_name || '',
    interaction_type: fields.interaction_type || 'Update',
    outcome: fields.outcome || '',
    new_status: fields.new_status ?? lead.lead_status ?? '',
    next_followup_at: fields.next_followup_at || '',
    remarks: fields.remarks || '',
    created_at: new Date().toISOString()
  };
}

function mapLatestSurveys(rows) {
  const byLead = new Map();
  for (const row of rows) {
    const leadId = String(row.lead_id || '').trim();
    if (!leadId) continue;
    const current = byLead.get(leadId);
    if (!current || Date.parse(row.updated_at || row.created_at || '') >=
      Date.parse(current.updated_at || current.created_at || '')) {
      byLead.set(leadId, row);
    }
  }
  return byLead;
}

function buildMetrics(leads, surveysByLead, tasksByLead, today) {
  let todayVisitsCount = 0;
  let overdueVisitsCount = 0;
  let upcomingVisitsCount = 0;
  let followupsTodayCount = 0;
  let overdueCallsCount = 0;
  let quotePendingCount = 0;
  let designPendingCount = 0;
  let readyForReviewCount = 0;
  let approvedDeliverablesCount = 0;
  let wonCount = 0;
  let wonDealValueInr = 0;
  let loanActiveCount = 0;
  const activeVisits = new Set();
  const wonOrLoan = new Set();

  for (const lead of leads) {
    const status = String(lead.lead_status || '');
    const closed = status === 'Won' || status === 'Lost';
    const visitDate = String(lead.site_visit_at || '').slice(0, 10);
    const followupDate = String(lead.next_followup_at || '').slice(0, 10);
    const survey = surveysByLead[String(lead.id)];
    const tasks = tasksByLead[String(lead.id)] || [];
    lead.is_survey_completed = Boolean(survey || lead.is_survey_completed);
    lead.is_visit_today = Boolean(visitDate && visitDate === today && !lead.is_survey_completed);
    lead.is_overdue_visit = Boolean(visitDate && visitDate < today && !lead.is_survey_completed);
    lead.is_upcoming_visit = Boolean(visitDate && visitDate > today && !lead.is_survey_completed);
    lead.is_overdue_call = Boolean(!closed && followupDate && followupDate < today);
    lead.has_quote_task = false;
    lead.has_design_task = false;
    lead.has_ready_for_review = false;

    if (lead.is_visit_today) todayVisitsCount++;
    if (lead.is_overdue_visit) overdueVisitsCount++;
    if (lead.is_upcoming_visit) upcomingVisitsCount++;
    if (!closed && followupDate === today) followupsTodayCount++;
    if (lead.is_overdue_call) overdueCallsCount++;

    for (const task of tasks) {
      const taskType = String(task.task_type || '').toLowerCase();
      const taskStatus = String(task.status || '').toLowerCase();
      const pending = ['pending', 'in progress', 'revision requested'].includes(taskStatus);
      if (taskType.includes('quot') && pending) {
        lead.has_quote_task = true;
        quotePendingCount++;
      }
      if (taskType.includes('design') && pending) {
        lead.has_design_task = true;
        designPendingCount++;
      }
      if (taskStatus === 'ready for review') {
        lead.has_ready_for_review = true;
        readyForReviewCount++;
      }
      if (taskStatus === 'approved') approvedDeliverablesCount++;
    }

    if (status === 'Site Visit Scheduled' || visitDate) activeVisits.add(String(lead.id));
    if (status === 'Won') {
      wonCount++;
      wonDealValueInr += Number(lead.deal_value_inr) || 0;
      wonOrLoan.add(String(lead.id));
    }
    if (String(lead.payment_method || '').toLowerCase() === 'loan' && status !== 'Lost') {
      loanActiveCount++;
      wonOrLoan.add(String(lead.id));
    }
  }

  return {
    myOwnedCount: leads.length,
    activeVisitsCount: activeVisits.size,
    todayVisitsCount,
    overdueVisitsCount,
    upcomingVisitsCount,
    completedSurveysCount: Object.keys(surveysByLead).length,
    followupsTodayCount,
    overdueCallsCount,
    quotePendingCount,
    designPendingCount,
    quoteDesignTotalLeads: leads.filter((lead) =>
      lead.has_quote_task || lead.has_design_task ||
      ['Quotation Required', 'Design Required', 'Quote / Design Required'].includes(lead.lead_status)
    ).length,
    readyForReviewCount,
    approvedDeliverablesCount,
    readyDeliverablesCount: readyForReviewCount + approvedDeliverablesCount,
    wonCount,
    wonDealValueInr,
    loanActiveCount,
    wonOrLoanCount: wonOrLoan.size
  };
}

function buildNotifications(leads, tasksByLead, today) {
  const notifications = [];
  for (const lead of leads) {
    const followupDate = String(lead.next_followup_at || '').slice(0, 10);
    if (followupDate && followupDate <= today && !['Won', 'Lost'].includes(lead.lead_status)) {
      notifications.push({
        id: `followup-${lead.id}`,
        type: followupDate < today ? 'overdue' : 'followup',
        title: followupDate < today ? 'Overdue follow-up' : 'Follow-up due today',
        body: `${lead.customer_name || lead.lead_code} • ${lead.next_followup_at}`,
        lead_id: lead.id,
        created_at: lead.next_followup_at
      });
    }
    for (const task of tasksByLead[String(lead.id)] || []) {
      if (String(task.status || '').toLowerCase() === 'revision requested') {
        notifications.push({
          id: `revision-${task.id}`,
          type: 'revision',
          title: 'Deliverable needs revision',
          body: `${lead.customer_name || lead.lead_code} • ${task.task_type || 'Desk task'}`,
          lead_id: lead.id,
          created_at: task.updated_at || task.created_at || ''
        });
      }
    }
  }
  return notifications.sort((a, b) => Date.parse(b.created_at || '') - Date.parse(a.created_at || ''));
}

function makeVersionToken(state) {
  return createHash('sha256')
    .update(JSON.stringify({
      leads: state.leads,
      surveysByLead: state.surveysByLead,
      tasksByLead: state.tasksByLead,
      assignedTasks: state.assignedTasks,
      todayIST: state.todayIST
    }))
    .digest('hex')
    .slice(0, 24);
}

async function loadSalesState(user) {
  const [allLeads, allSurveys, allHandovers, allTasks, allEmployees, allLogs] = await Promise.all([
    getTableData('Leads'),
    getTableData('Site_Surveys'),
    getTableData('Task_Handovers'),
    getTableData('Assigned_Tasks'),
    getTableData('Employees'),
    getTableData('Interaction_Logs')
  ]);
  const employeeId = String(user.id || '').trim();
  const employees = new Map((allEmployees || [])
    .filter(isEmployeeActive)
    .map(sanitizeEmployee)
    .filter(Boolean)
    .map((employee) => [String(employee.id || '').trim(), employee]));
  const leads = (allLeads || [])
    .filter((lead) => String(lead.assigned_sales_id || '').trim() === employeeId)
    .map((lead) => {
      const telecaller = employees.get(String(lead.assigned_telecaller_id || '').trim());
      return {
        ...lead,
        sales_name: user.full_name || lead.sales_name || '',
        telecaller_name: telecaller ? telecaller.full_name : (lead.telecaller_name || ''),
        assigned_sales_name: user.full_name || lead.assigned_sales_name || ''
      };
    });
  const leadIds = new Set(leads.map((lead) => String(lead.id || '').trim()));
  const surveyByLead = mapLatestSurveys((allSurveys || []).filter((row) =>
    leadIds.has(String(row.lead_id || '').trim())
  ));
  const surveysByLead = Object.fromEntries(surveyByLead);
  const tasksByLead = {};
  for (const task of allHandovers || []) {
    const leadId = String(task.lead_id || '').trim();
    if (!leadIds.has(leadId)) continue;
    if (!tasksByLead[leadId]) tasksByLead[leadId] = [];
    tasksByLead[leadId].push(task);
  }
  const logsByLead = {};
  for (const log of allLogs || []) {
    const leadId = String(log.lead_id || '').trim();
    if (!leadIds.has(leadId)) continue;
    if (!logsByLead[leadId]) logsByLead[leadId] = [];
    logsByLead[leadId].push(log);
  }
  for (const logs of Object.values(logsByLead)) {
    logs.sort((a, b) => Date.parse(b.created_at || '') - Date.parse(a.created_at || ''));
  }
  const assignedTasks = (allTasks || []).filter((task) =>
    String(task.assigned_to_emp_id || '').trim() === employeeId
  );
  const todayIST = todayDateStrIST();
  const metrics = buildMetrics(leads, surveysByLead, tasksByLead, todayIST);
  const state = {
    success: true,
    leads,
    logsByLead,
    surveysByLead,
    tasksByLead,
    assignedTasks,
    notifications: buildNotifications(leads, tasksByLead, todayIST),
    metrics,
    todayIST,
    serverTimeIST: nowIST(),
    syncedAtIST: nowIST()
  };
  state.mutationVersion = makeVersionToken(state);
  state.versionToken = state.mutationVersion;
  return state;
}

async function getOwnedSalesLead(leadId, user) {
  const id = String(leadId || '').trim();
  if (!id) throw new Error('Lead ID is required.');
  const lead = (await getTableData('Leads')).find((row) => String(row.id || '').trim() === id);
  if (!lead || String(lead.assigned_sales_id || '').trim() !== String(user.id || '').trim()) {
    throw new Error('Lead not found in your assigned queue.');
  }
  return lead;
}

async function getSalesTask(taskId, user) {
  const id = String(taskId || '').trim();
  if (!id) throw new Error('Task ID is required.');
  const task = (await getTableData('Task_Handovers')).find((row) => String(row.id || '').trim() === id);
  if (!task) throw new Error('Deliverable task not found.');
  const lead = await getOwnedSalesLead(task.lead_id, user);
  return { task, lead };
}

function buildLeadFields(payload, existing = {}) {
  const customerName = cleanText(payload.customer_name ?? existing.customer_name, 'Customer name', 160, true);
  const mobile = normalizeMobile(payload.mobile_number ?? existing.mobile_number);
  if (!mobile) throw new Error('Enter a valid 10-digit Indian mobile number.');
  const location = cleanText(payload.location ?? existing.location, 'Location', 200, true);
  const capacityRaw = String(payload.system_capacity_kw ?? existing.system_capacity_kw ?? '').trim();
  const capacity = capacityRaw ? Number(capacityRaw) : null;
  if (capacity !== null && (!Number.isFinite(capacity) || capacity < 0 || capacity > 500)) {
    throw new Error('System capacity must be between 0 and 500 kW.');
  }
  return {
    customer_name: customerName,
    mobile_number: mobile,
    location,
    system_capacity_kw: capacity,
    address: cleanText(payload.address ?? existing.address, 'Address', 500),
    monthly_electricity_bill: cleanText(
      payload.monthly_electricity_bill ?? existing.monthly_electricity_bill,
      'Monthly electricity bill',
      80,
      true
    ),
    solar_requirements: cleanText(
      payload.solar_requirements ?? existing.solar_requirements,
      'Solar requirements',
      2000
    ),
    lead_source: cleanText(payload.lead_source ?? existing.lead_source ?? 'Direct', 'Lead source', 120) || 'Direct'
  };
}

function findDuplicate(mobile, activeLeads, disqualifiedLeads, exceptId = '') {
  const mobileKey = normalizeMobileKey(mobile);
  return [...activeLeads, ...disqualifiedLeads].find((lead) =>
    String(lead.id || '').trim() !== exceptId &&
    normalizeMobileKey(lead.mobile_number) === mobileKey
  ) || null;
}

async function getDuplicateRows() {
  const [activeLeads, disqualifiedLeads] = await Promise.all([
    getTableData('Leads'),
    getTableData('Disqualified_Leads')
  ]);
  return { activeLeads, disqualifiedLeads };
}

async function chooseDeskEmployee(role, employees, handovers) {
  const eligible = employees.filter((employee) =>
    isEmployeeActive(employee) && String(employee.role || '').trim().toLowerCase() === role
  );
  if (!eligible.length) throw new Error(`No active ${role} employee is available for automatic routing.`);
  const openCounts = new Map(eligible.map((employee) => [String(employee.id), 0]));
  for (const task of handovers) {
    if (['approved', 'completed', 'closed'].includes(String(task.status || '').toLowerCase())) continue;
    const id = String(task.assigned_to_emp_id || '').trim();
    if (openCounts.has(id)) openCounts.set(id, openCounts.get(id) + 1);
  }
  return eligible.sort((a, b) =>
    openCounts.get(String(a.id)) - openCounts.get(String(b.id)) ||
    String(a.id).localeCompare(String(b.id))
  )[0];
}

function taskKindsForStatus(status) {
  if (status === 'Quotation Required') return ['Quotation'];
  if (status === 'Design Required') return ['Design'];
  if (status === 'Quote / Design Required') return ['Quotation', 'Design'];
  return [];
}

function assertDeskAvailability(kinds, employees) {
  for (const kind of kinds) {
    const role = kind === 'Quotation' ? 'quotation' : 'design';
    if (!employees.some((employee) =>
      isEmployeeActive(employee) && String(employee.role || '').trim().toLowerCase() === role
    )) {
      throw new Error(`No active ${role} employee is available for automatic routing.`);
    }
  }
}

function getUnassignedTaskKinds(lead, kinds, handovers) {
  const existingKinds = new Set((handovers || [])
    .filter((task) => String(task.lead_id || '').trim() === String(lead.id || ''))
    .filter((task) => !['approved', 'completed', 'closed'].includes(String(task.status || '').toLowerCase()))
    .map((task) => String(task.task_type || '').toLowerCase()));
  return kinds.filter((kind) => !existingKinds.has(kind.toLowerCase()));
}

async function createDeskTasks(lead, kinds, user, handovers, employees) {
  const created = [];
  const kindsToCreate = getUnassignedTaskKinds(lead, kinds, handovers);
  try {
    for (const kind of kindsToCreate) {
      const role = kind === 'Quotation' ? 'quotation' : 'design';
      const target = await chooseDeskEmployee(role, employees, handovers);
      const task = await insertRecord('Task_Handovers', {
        id: randomUUID(),
        lead_id: lead.id,
        lead_code: lead.lead_code || '',
        task_type: kind,
        assigned_to_emp_id: target.id,
        status: 'Pending',
        external_url: '',
        remarks: '',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      });
      created.push(task);
      handovers.push(task);
    }
  } catch (error) {
    const rollbackErrors = [];
    for (const task of created.reverse()) {
      try {
        await deleteRecordById('Task_Handovers', task.id);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError.message);
      }
    }
    if (rollbackErrors.length) {
      throw new Error(`Desk routing failed and task rollback failed: ${rollbackErrors.join('; ')}`);
    }
    throw error;
  }
  return created;
}

async function getSalesDelta(user, leadId) {
  const state = await loadSalesState(user);
  const lead = state.leads.find((row) => String(row.id || '') === String(leadId || ''));
  return {
    success: true,
    lead: lead || null,
    survey: state.surveysByLead[String(leadId || '')] || null,
    tasks: state.tasksByLead[String(leadId || '')] || [],
    dispatchedTasks: state.tasksByLead[String(leadId || '')] || [],
    assignedTasks: state.assignedTasks,
    metrics: state.metrics,
    mutationVersion: state.mutationVersion
  };
}

export async function getSalesFastPayload(currentUserId = '', forceRefresh = false, sessionToken = '') {
  const user = await requireSales(sessionToken, currentUserId);
  return loadSalesState(user);
}

export async function syncSalesPortalData(currentUserId = '', clientVersion = '', sessionToken = '') {
  const user = await requireSales(sessionToken, currentUserId);
  const state = await loadSalesState(user);
  if (clientVersion && clientVersion === state.mutationVersion) {
    return { success: true, unchanged: true, mutationVersion: state.mutationVersion, versionToken: state.versionToken };
  }
  return { success: true, data: state, mutationVersion: state.mutationVersion, versionToken: state.versionToken };
}

export async function getSalesLeadLogs(leadId, forceRefresh = false, sessionToken = '') {
  const user = await requireSales(sessionToken);
  const lead = await getOwnedSalesLead(leadId, user);
  const logs = (await getTableData('Interaction_Logs'))
    .filter((row) => String(row.lead_id || '').trim() === String(lead.id))
    .sort((a, b) => Date.parse(b.created_at || '') - Date.parse(a.created_at || ''));
  return { success: true, logs };
}

export async function salesUpdateAssignedTask(taskId, newStatus, unused = '', currentUserId = '', sessionToken = '') {
  const user = await requireSales(sessionToken, currentUserId);
  const id = String(taskId || '').trim();
  const status = String(newStatus || '').trim();
  if (!id) throw new Error('Task ID is required.');
  if (!['In Progress', 'Completed'].includes(status)) throw new Error('Select a valid task status.');
  const tasks = await getTableData('Assigned_Tasks');
  const task = tasks.find((row) =>
    String(row.id || '').trim() === id &&
    String(row.assigned_to_emp_id || '').trim() === String(user.id || '').trim()
  );
  if (!task) throw new Error('Assigned task not found.');
  const updated = await updateRecordById('Assigned_Tasks', id, {
    status,
    is_completed: status === 'Completed',
    updated_at: new Date().toISOString()
  });
  if (!updated) throw new Error('Could not update task status.');
  return { success: true, task: updated };
}

export async function updateSalesInlineLoanStatus(leadId, loanStatus, currentUserId = '', sessionToken = '') {
  const user = await requireSales(sessionToken, currentUserId);
  const lead = await getOwnedSalesLead(leadId, user);
  const status = cleanText(loanStatus, 'Loan status', 80, true);
  if (!LOAN_STATUSES.has(status)) throw new Error('Select a valid loan status.');
  const updated = await updateRecordById('Leads', lead.id, {
    loan_status: status,
    updated_at: new Date().toISOString()
  });
  if (!updated) throw new Error('Could not update loan status.');
  return { ...(await getSalesDelta(user, lead.id)), lead: { ...lead, ...updated } };
}

export async function approveAndSendSalesDeliverable(taskId, currentUserId = '', sessionToken = '') {
  const user = await requireSales(sessionToken, currentUserId);
  const { task, lead } = await getSalesTask(taskId, user);
  const status = String(task.status || '').toLowerCase();
  if (['approved', 'completed', 'closed'].includes(status)) throw new Error('This deliverable is already approved.');
  if (status !== 'ready for review') {
    throw new Error('This deliverable is not ready for Sales review yet.');
  }
  const updated = await updateRecordById('Task_Handovers', task.id, {
    status: 'Approved',
    updated_at: new Date().toISOString()
  });
  if (!updated) throw new Error('Could not approve this deliverable.');
  const log = await insertRecord('Interaction_Logs', makeInteractionLog(lead, user, {
    interaction_type: 'Deliverable Approval',
    outcome: `${task.task_type || 'Desk'} deliverable approved`,
    remarks: ''
  }));
  const delta = await getSalesDelta(user, lead.id);
  return { ...delta, task: updated, log };
}

export async function reassignSalesDeliverableTask(taskId, remarks, currentUserId = '', sessionToken = '') {
  const user = await requireSales(sessionToken, currentUserId);
  const { task, lead } = await getSalesTask(taskId, user);
  if (String(task.status || '').toLowerCase() !== 'ready for review') {
    throw new Error('Only deliverables ready for Sales review can be sent for revision.');
  }
  const revisionNotes = cleanText(remarks, 'Revision remarks', 1000, true);
  const updated = await updateRecordById('Task_Handovers', task.id, {
    status: 'Revision Requested',
    remarks: revisionNotes,
    updated_at: new Date().toISOString()
  });
  if (!updated) throw new Error('Could not request a deliverable revision.');
  const log = await insertRecord('Interaction_Logs', makeInteractionLog(lead, user, {
    interaction_type: 'Deliverable Revision',
    outcome: `${task.task_type || 'Desk'} revision requested`,
    remarks: revisionNotes
  }));
  const delta = await getSalesDelta(user, lead.id);
  return { ...delta, task: updated, log };
}

export async function submitSalesSiteSurvey(payload = {}, currentUserId = '', sessionToken = '') {
  const user = await requireSales(sessionToken, currentUserId);
  assertPayload(payload, 'Survey details');
  const lead = await getOwnedSalesLead(payload.lead_id, user);
  const surveyFields = {};
  for (const key of SURVEY_FIELDS) {
    if (payload[key] === undefined) continue;
    if (key === 'other_photos') {
      if (!Array.isArray(payload[key])) throw new Error('Other photos must be a list of links.');
      surveyFields[key] = payload[key]
        .filter((url) => String(url || '').trim())
        .map(validateMediaUrl);
    } else if (MEDIA_FIELDS.has(key)) {
      surveyFields[key] = String(payload[key] || '').trim()
        ? validateMediaUrl(payload[key])
        : '';
    } else {
      surveyFields[key] = cleanText(payload[key], key.replace(/_/g, ' '), key.endsWith('_url') ? 2048 : 500);
    }
  }
  if (!surveyFields.roof_structure || !surveyFields.system_type || !surveyFields.connection_phase) {
    throw new Error('Roof structure, system type, and connection phase are required.');
  }
  const recommendedKw = Number(surveyFields.recommended_kw);
  if (!Number.isFinite(recommendedKw) || recommendedKw <= 0 || recommendedKw > 500) {
    throw new Error('Recommended system capacity must be between 0 and 500 kW.');
  }
  surveyFields.recommended_kw = recommendedKw;

  const requestedKinds = Array.isArray(payload.dispatch_tasks)
    ? [...new Set(payload.dispatch_tasks.map((value) => String(value).trim()).filter((value) =>
      ['Quotation', 'Design'].includes(value)
    ))]
    : [];
  const nextFollowupAt = validateDateTime(payload.next_followup_at, 'Next follow-up');
  const [allSurveys, allHandovers, employees] = await Promise.all([
    getTableData('Site_Surveys'),
    getTableData('Task_Handovers'),
    getTableData('Employees')
  ]);
  const existingId = String(payload.survey_id || '').trim();
  const existing = existingId
    ? allSurveys.find((row) => String(row.id || '').trim() === existingId &&
      String(row.lead_id || '').trim() === String(lead.id))
    : mapLatestSurveys(allSurveys).get(String(lead.id));
  if (existingId && !existing) throw new Error('The survey could not be found for this assigned lead.');
  const activeEmployees = (employees || []).filter(isEmployeeActive);
  assertDeskAvailability(getUnassignedTaskKinds(lead, requestedKinds, allHandovers), activeEmployees);

  const timestamp = new Date().toISOString();
  const surveyRecord = {
    ...surveyFields,
    lead_id: lead.id,
    lead_code: lead.lead_code || '',
    sales_emp_id: user.id,
    sales_emp_name: user.full_name || '',
    updated_at: timestamp
  };
  const survey = existing
    ? await updateRecordById('Site_Surveys', existing.id, surveyRecord)
    : await insertRecord('Site_Surveys', { id: randomUUID(), ...surveyRecord, created_at: timestamp });
  if (!survey) throw new Error('Could not save the site survey.');

  const createdTasks = await createDeskTasks(
    lead,
    requestedKinds,
    user,
    allHandovers,
    activeEmployees
  );
  const nextStatus = requestedKinds.length === 2 ? 'Quote / Design Required'
    : (requestedKinds[0] === 'Quotation' ? 'Quotation Required'
      : (requestedKinds[0] === 'Design' ? 'Design Required' : 'Site Visit Scheduled'));
  const leadPatch = {
    lead_status: nextStatus,
    next_followup_at: nextFollowupAt || null,
    updated_at: timestamp
  };
  const updatedLead = await updateRecordById('Leads', lead.id, leadPatch);
  if (!updatedLead) throw new Error('Survey was saved, but the lead status could not be updated.');
  const log = await insertRecord('Interaction_Logs', makeInteractionLog(lead, user, {
    interaction_type: 'Site Survey',
    outcome: 'Site survey submitted',
    new_status: nextStatus,
    next_followup_at: nextFollowupAt
  }));
  const delta = await getSalesDelta(user, lead.id);
  return { ...delta, lead: { ...lead, ...updatedLead }, survey, dispatchedTasks: createdTasks, log };
}

function validateMediaUrl(value) {
  const url = cleanText(value, 'Media URL', 2048, true);
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Media URL must be a valid HTTPS link.');
  }
  if (parsed.protocol !== 'https:') throw new Error('Media URL must use HTTPS.');
  if (parsed.hostname !== 'mega.nz' && parsed.hostname !== 'drive.google.com' &&
    parsed.hostname !== 'docs.google.com' && parsed.hostname !== 'mega.co.nz') {
    throw new Error('Media URL must be a MEGA or existing Google Drive link.');
  }
  return url;
}

export async function attachSalesSurveyMedia(surveyId, leadId, mediaPatch = {}, currentUserId = '', sessionToken = '') {
  const user = await requireSales(sessionToken, currentUserId);
  assertPayload(mediaPatch, 'Media updates');
  const lead = await getOwnedSalesLead(leadId, user);
  const id = String(surveyId || '').trim();
  if (!id) throw new Error('Survey ID is required.');
  const survey = (await getTableData('Site_Surveys')).find((row) =>
    String(row.id || '').trim() === id &&
    String(row.lead_id || '').trim() === String(lead.id)
  );
  if (!survey) throw new Error('Survey not found for this assigned lead.');
  const patch = {};
  for (const [key, value] of Object.entries(mediaPatch)) {
    if (!MEDIA_FIELDS.has(key)) throw new Error(`Unsupported survey media field: ${key}`);
    if (key === 'other_photos') {
      if (!Array.isArray(value)) throw new Error('Other photos must be a list of links.');
      patch[key] = value.map(validateMediaUrl);
    } else {
      patch[key] = validateMediaUrl(value);
    }
  }
  if (!Object.keys(patch).length) throw new Error('At least one media link is required.');
  patch.updated_at = new Date().toISOString();
  const updated = await updateRecordById('Site_Surveys', survey.id, patch);
  if (!updated) throw new Error('Could not attach media links to the survey.');
  const delta = await getSalesDelta(user, lead.id);
  return { ...delta, survey: { ...survey, ...updated } };
}

export async function updateSalesDealAndLoan(payload = {}, currentUserId = '', sessionToken = '') {
  const user = await requireSales(sessionToken, currentUserId);
  assertPayload(payload, 'Deal updates');
  const lead = await getOwnedSalesLead(payload.lead_id, user);
  const status = cleanText(payload.lead_status, 'Lead status', 64, true);
  if (!LEAD_STATUSES.has(status)) throw new Error('Select a valid lead status.');
  const paymentMethod = cleanText(payload.payment_method || 'Self-Funded', 'Payment method', 32);
  if (!['Loan', 'Self-Funded'].includes(paymentMethod)) throw new Error('Select a valid payment method.');
  const loanStatus = paymentMethod === 'Loan'
    ? cleanText(payload.loan_status, 'Loan status', 80, true)
    : 'Not Applicable (Self-Funded)';
  if (paymentMethod === 'Loan' && !LOAN_STATUSES.has(loanStatus)) throw new Error('Select a valid loan status.');
  const nextFollowupAt = validateDateTime(payload.next_followup_at, 'Next follow-up');
  const dealValue = payload.deal_value_inr === '' || payload.deal_value_inr == null
    ? null : Number(payload.deal_value_inr);
  const advance = payload.advance_amount_inr === '' || payload.advance_amount_inr == null
    ? null : Number(payload.advance_amount_inr);
  if (dealValue !== null && (!Number.isFinite(dealValue) || dealValue < 0)) throw new Error('Deal value is invalid.');
  if (advance !== null && (!Number.isFinite(advance) || advance < 0)) throw new Error('Advance amount is invalid.');

  const leadPatch = {
    lead_status: status,
    payment_method: paymentMethod,
    loan_status: loanStatus,
    deal_value_inr: dealValue,
    advance_amount_inr: status === 'Won' ? advance : (lead.advance_amount_inr || null),
    advance_payment_mode: status === 'Won'
      ? cleanText(payload.advance_payment_mode || '', 'Advance payment mode', 40)
      : (lead.advance_payment_mode || ''),
    next_followup_at: nextFollowupAt || null,
    updated_at: new Date().toISOString()
  };
  const kinds = taskKindsForStatus(status);
  let handovers = [];
  let employees = [];
  if (kinds.length) {
    [handovers, employees] = await Promise.all([
      getTableData('Task_Handovers'),
      getTableData('Employees')
    ]);
    employees = employees.filter(isEmployeeActive);
    assertDeskAvailability(getUnassignedTaskKinds(lead, kinds, handovers), employees);
  }
  const updated = await updateRecordById('Leads', lead.id, leadPatch);
  if (!updated) throw new Error('Could not update deal details.');
  let createdTasks = [];
  if (kinds.length) {
    createdTasks = await createDeskTasks(
      { ...lead, ...updated },
      kinds,
      user,
      handovers,
      employees
    );
  }
  const log = await insertRecord('Interaction_Logs', makeInteractionLog(lead, user, {
    interaction_type: 'Deal Update',
    outcome: cleanText(payload.outcome, 'Outcome', 240),
    new_status: status,
    next_followup_at: nextFollowupAt,
    remarks: cleanText(payload.remarks, 'Remarks', 2000)
  }));
  const delta = await getSalesDelta(user, lead.id);
  return { ...delta, lead: { ...lead, ...updated }, dispatchedTasks: createdTasks, log };
}

export async function updateSalesLeadDetails(leadId, patch = {}, currentUserId = '', sessionToken = '') {
  const user = await requireSales(sessionToken, currentUserId);
  assertPayload(patch, 'Lead updates');
  const lead = await getOwnedSalesLead(leadId, user);
  const fields = buildLeadFields(patch, lead);
  const { activeLeads, disqualifiedLeads } = await getDuplicateRows();
  const duplicate = findDuplicate(fields.mobile_number, activeLeads, disqualifiedLeads, String(lead.id));
  if (duplicate) {
    return {
      success: false,
      error: `A lead with this mobile number already exists${duplicate.lead_code ? ` (${duplicate.lead_code})` : ''}.`
    };
  }
  const updated = await updateRecordById('Leads', lead.id, {
    ...fields,
    updated_at: new Date().toISOString()
  });
  if (!updated) throw new Error('Could not update lead details.');
  return { ...(await getSalesDelta(user, lead.id)), lead: { ...lead, ...updated } };
}

export async function archiveSalesLead(leadId, reason = '', currentUserId = '', sessionToken = '') {
  const user = await requireSales(sessionToken, currentUserId);
  const lead = await getOwnedSalesLead(leadId, user);
  const archivedReason = cleanText(reason, 'Archive reason', 500, true);
  const archived = await insertRecord('Archived_Leads', {
    ...lead,
    archived_reason: archivedReason,
    archived_by_name: user.full_name || 'Field Sales',
    archived_by_emp_id: user.id,
    archived_at: nowIST()
  });
  try {
    await deleteRecordById('Leads', lead.id);
  } catch (error) {
    try {
      await deleteRecordById('Archived_Leads', archived.id || lead.id);
    } catch (rollbackError) {
      throw new Error(`Lead archive failed and archive rollback failed: ${rollbackError.message}`);
    }
    throw error;
  }
  return { success: true, archivedLeadId: lead.id };
}

export async function createSalesFieldLead(payload = {}, currentUserId = '', sessionToken = '') {
  const user = await requireSales(sessionToken, currentUserId);
  assertPayload(payload, 'Lead details');
  const fields = buildLeadFields(payload);
  const { activeLeads, disqualifiedLeads } = await getDuplicateRows();
  const duplicate = findDuplicate(fields.mobile_number, activeLeads, disqualifiedLeads);
  if (duplicate) {
    return {
      success: false,
      isDuplicate: true,
      existingLead: duplicate,
      error: `A lead with this mobile number already exists${duplicate.lead_code ? ` (${duplicate.lead_code})` : ''}.`
    };
  }
  const billAmount = parseBillAmount(fields.monthly_electricity_bill);
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  const visitAt = validateDateTime(payload.site_visit_at, 'Site visit');
  if (billAmount !== null && billAmount < 500) {
    const disqualifiedLead = await insertRecord('Disqualified_Leads', {
      id,
      lead_code: createLeadCode(id),
      ...fields,
      status: 'Disqualified',
      disqualification_reason: 'Monthly electricity bill is below ₹500.',
      assigned_sales_id: user.id,
      assigned_at: nowIST(),
      created_at: createdAt
    });
    return { success: true, disqualifiedLead };
  }
  const lead = await insertRecord('Leads', {
    id,
    lead_code: createLeadCode(id),
    ...fields,
    lead_status: visitAt ? 'Site Visit Scheduled' : 'New',
    assigned_telecaller_id: null,
    assigned_sales_id: user.id,
    next_followup_at: null,
    site_visit_at: visitAt || null,
    created_at: createdAt,
    updated_at: createdAt
  });
  return { ...(await getSalesDelta(user, lead.id)), lead };
}
