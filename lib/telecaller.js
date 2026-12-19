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
function cleanText(value, label, maxLength, required = false) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > maxLength) throw new Error(`${label} must be ${maxLength} characters or fewer.`);
  if (required && !text) throw new Error(`${label} is required.`);
  return text;
}

export function normalizeMobile(value) {
  let digits = String(value ?? '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? digits : '';
}

function normalizeMobileKey(value) {
  const clean = normalizeMobile(value);
  return clean || String(value ?? '').replace(/\D/g, '');
}

export function parseBillAmount(value) {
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

function cleanCapacity(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const capacity = Number(raw);
  if (!Number.isFinite(capacity) || capacity < 0 || capacity > 500) {
    throw new Error('System capacity must be between 0 and 500 kW.');
  }
  return capacity;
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

function validateLeadStatus(value, allowed = LEAD_STATUSES) {
  const status = cleanText(value, 'Lead status', 64, true);
  if (!allowed.has(status)) throw new Error('Select a valid lead status.');
  return status;
}

function assertPayload(payload, label) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error(`${label} are required.`);
  }
}

async function requireTelecaller(sessionToken, currentUserId = '') {
  const user = await requireKypasSession(sessionToken, ['telecaller']);
  const requestedId = String(currentUserId || '').trim();
  if (requestedId && requestedId !== String(user.id || '').trim()) {
    throw new Error('The active session does not match this telecaller.');
  }
  return user;
}

function mapEmployees(employees) {
  const byId = new Map(
    employees
      .filter((employee) => employee && employee.id)
      .map((employee) => [String(employee.id).trim(), employee])
  );
  return byId;
}

function mapSurveys(surveys) {
  const byLeadId = new Map();
  for (const survey of surveys) {
    const leadId = String(survey.lead_id || '').trim();
    const existing = byLeadId.get(leadId);
    if (!leadId || (existing && Date.parse(existing.created_at || '') >= Date.parse(survey.created_at || ''))) continue;
    byLeadId.set(leadId, survey);
  }
  return byLeadId;
}

function sortTelecallerLeads(leads, today) {
  const priority = (lead) => {
    const status = String(lead.lead_status || '').trim();
    if (status === 'Won' || status === 'Lost') return 5;
    if (status === 'Site Visit Scheduled' || String(lead.assigned_sales_id || '').trim()) return 4;

    const followupDate = String(lead.next_followup_at || '').trim().slice(0, 10);
    if (!followupDate) return 3;
    if (followupDate < today) return 0;
    if (followupDate === today) return 1;
    return 2;
  };

  return leads
    .map((lead, index) => ({ lead, index, followupDate: String(lead.next_followup_at || '').trim().slice(0, 10) }))
    .sort((left, right) => {
      const priorityDifference = priority(left.lead) - priority(right.lead);
      if (priorityDifference) return priorityDifference;
      if (priority(left.lead) <= 2 && left.followupDate !== right.followupDate) {
        return left.followupDate.localeCompare(right.followupDate);
      }
      return left.index - right.index;
    })
    .map(({ lead }) => lead);
}

function enrichLead(lead, employees, surveyByLead) {
  const telecaller = employees.get(String(lead.assigned_telecaller_id || '').trim());
  const salesRep = employees.get(String(lead.assigned_sales_id || '').trim());
  const survey = surveyByLead.get(String(lead.id || '').trim());
  return {
    ...lead,
    telecaller_name: String((telecaller && telecaller.full_name) || lead.telecaller_name || '').trim(),
    assigned_telecaller_name: String((telecaller && telecaller.full_name) || lead.assigned_telecaller_name || '').trim(),
    assigned_sales_name: String((salesRep && salesRep.full_name) || lead.assigned_sales_name || '').trim(),
    is_survey_completed: Boolean(lead.is_survey_completed || survey),
    survey_completed_at: lead.survey_completed_at || (survey && (survey.completed_at || survey.submitted_at || survey.created_at)) || ''
  };
}

async function enrichLeadForClient(lead) {
  const [allEmployees, surveys] = await Promise.all([
    getTableData('Employees'),
    getTableData('Site_Surveys')
  ]);
  const employees = mapEmployees(allEmployees.filter(isEmployeeActive).map(sanitizeEmployee));
  return enrichLead(lead, employees, mapSurveys(surveys));
}

function makeVersionToken(state) {
  return createHash('sha256')
    .update(JSON.stringify({
      leads: state.leads,
      logsByLeadId: state.logsByLeadId,
      assignedDisqualifiedLeads: state.assignedDisqualifiedLeads,
      assignedTasks: state.assignedTasks,
      salesReps: state.salesReps,
      telecallers: state.telecallers,
      todayIST: state.todayIST
    }))
    .digest('hex')
    .slice(0, 24);
}

async function loadTelecallerState(user) {
  const [allLeads, allLogs, allDisqualified, allEmployees, allTasks, surveys] = await Promise.all([
    getTableData('Leads'),
    getTableData('Interaction_Logs'),
    getTableData('Disqualified_Leads'),
    getTableData('Employees'),
    getTableData('Assigned_Tasks'),
    getTableData('Site_Surveys')
  ]);
  const employeeId = String(user.id || '').trim();
  const activeEmployees = allEmployees.filter(isEmployeeActive).map(sanitizeEmployee);
  const employeesById = mapEmployees(activeEmployees);
  const surveyByLead = mapSurveys(surveys);

  const todayIST = todayDateStrIST();
  const leads = sortTelecallerLeads(allLeads
    .filter((lead) => String(lead.assigned_telecaller_id || '').trim() === employeeId)
    .map((lead) => enrichLead(lead, employeesById, surveyByLead)), todayIST);
  const leadIds = new Set(leads.map((lead) => String(lead.id || '').trim()));
  const logsByLeadId = {};
  for (const log of allLogs) {
    const leadId = String(log.lead_id || '').trim();
    if (!leadIds.has(leadId)) continue;
    if (!logsByLeadId[leadId]) logsByLeadId[leadId] = [];
    logsByLeadId[leadId].push(log);
  }
  for (const logs of Object.values(logsByLeadId)) {
    logs.sort((left, right) => Date.parse(right.created_at || '') - Date.parse(left.created_at || ''));
  }

  const assignedDisqualifiedLeads = allDisqualified.filter((lead) =>
    String(lead.assigned_telecaller_id || '').trim() === employeeId &&
    String(lead.status || '').trim() !== 'Re-Qualified'
  );
  const assignedTasks = allTasks.filter((task) =>
    String(task.assigned_to_emp_id || '').trim() === employeeId
  );
  const salesReps = activeEmployees.filter((employee) => String(employee.role || '').toLowerCase() === 'sales');
  const telecallers = activeEmployees.filter((employee) => String(employee.role || '').toLowerCase() === 'telecaller');
  const state = {
    success: true,
    telecallerName: user.full_name || '',
    leads,
    logsByLeadId,
    assignedDisqualifiedLeads,
    salesReps,
    telecallers,
    assignedTasks,
    openAssignedTasksCount: assignedTasks.filter((task) =>
      task.is_completed !== true &&
      String(task.status || '').trim().toLowerCase() !== 'completed'
    ).length,
    todayIST,
    syncedAtIST: nowIST()
  };
  state.mutationVersion = makeVersionToken(state);
  state.versionToken = state.mutationVersion;
  return state;
}

async function getLeadForTelecaller(leadId, user) {
  const id = String(leadId || '').trim();
  if (!id) throw new Error('Lead ID is required.');
  const leads = await getTableData('Leads');
  const lead = leads.find((row) => String(row.id || '').trim() === id);
  if (!lead || String(lead.assigned_telecaller_id || '').trim() !== String(user.id || '').trim()) {
    throw new Error('Lead not found in your assigned queue.');
  }
  return lead;
}

async function getDisqualifiedLeadForTelecaller(disqualifiedId, user) {
  const id = String(disqualifiedId || '').trim();
  if (!id) throw new Error('Disqualified lead ID is required.');
  const leads = await getTableData('Disqualified_Leads');
  const lead = leads.find((row) => String(row.id || '').trim() === id);
  if (
    !lead ||
    String(lead.assigned_telecaller_id || '').trim() !== String(user.id || '').trim() ||
    String(lead.status || '').trim() === 'Re-Qualified'
  ) {
    throw new Error('Disqualified lead not found in your assigned queue.');
  }
  return lead;
}

function createLeadCode(id, date = new Date()) {
  return `LD-${todayDateStrIST(date).replace(/-/g, '')}-${id.slice(0, 8).toUpperCase()}`;
}

function findDuplicate(mobile, activeLeads, disqualifiedLeads, exceptId = '') {
  const mobileKey = normalizeMobileKey(mobile);
  if (!mobileKey) return null;
  return [...activeLeads, ...disqualifiedLeads].find((lead) =>
    String(lead.id || '').trim() !== exceptId &&
    normalizeMobileKey(lead.mobile_number) === mobileKey
  ) || null;
}

function makeLogRecord(lead, user, fields = {}) {
  return {
    id: randomUUID(),
    lead_id: lead.id,
    lead_code: lead.lead_code || '',
    employee_id: user.id,
    employee_name: user.full_name || '',
    interaction_type: fields.interaction_type || 'Call',
    outcome: fields.outcome || '',
    new_status: fields.new_status ?? lead.lead_status ?? '',
    next_followup_at: fields.next_followup_at || '',
    remarks: fields.remarks || '',
    created_at: new Date().toISOString()
  };
}

export function territoryMatches(location, territories) {
  const cleanLocation = String(location || '').trim().toLowerCase();
  if (!cleanLocation) return false;
  const list = String(territories || '')
    .split(/[,;|]/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return list.some((territory) => cleanLocation.includes(territory) || territory.includes(cleanLocation));
}

function chooseSalesRep(location, salesReps) {
  return salesReps.find((employee) => territoryMatches(location, employee.assigned_territories)) || null;
}

function buildLeadFields(payload, options = {}) {
  const customerName = cleanText(payload.customer_name, 'Customer name', 160, !options.allowIncomplete);
  const mobile = cleanText(payload.mobile_number, 'Mobile number', 40, !options.allowIncomplete);
  const normalizedMobile = normalizeMobile(mobile);
  const location = cleanText(payload.location, 'Location', 200, !options.allowIncomplete);
  if (!options.allowIncomplete && !normalizedMobile) throw new Error('Enter a valid 10-digit Indian mobile number.');
  const bill = cleanText(
    payload.monthly_electricity_bill,
    'Monthly electricity bill',
    80,
    !options.allowIncomplete && !options.allowMissingBill
  );
  return {
    customer_name: customerName,
    mobile_number: normalizedMobile || mobile,
    location,
    lead_source: cleanText(payload.lead_source || 'Direct', 'Lead source', 120) || 'Direct',
    monthly_electricity_bill: bill,
    system_capacity_kw: cleanCapacity(payload.system_capacity_kw),
    address: cleanText(payload.address, 'Address', 500),
    solar_requirements: cleanText(payload.solar_requirements || payload.notes, 'Solar requirements', 2000)
  };
}

function makeLeadRecord(fields, user, id = randomUUID()) {
  const createdAt = new Date().toISOString();
  return {
    id,
    lead_code: createLeadCode(id),
    ...fields,
    lead_status: 'New',
    assigned_telecaller_id: user.id,
    assigned_sales_id: null,
    next_followup_at: null,
    site_visit_at: null,
    created_at: createdAt,
    updated_at: createdAt
  };
}

function makeDisqualifiedRecord(fields, user, reason, id = randomUUID()) {
  return {
    id,
    lead_code: createLeadCode(id),
    ...fields,
    status: 'Disqualified',
    disqualification_reason: reason,
    notes: fields.solar_requirements || '',
    assigned_telecaller_id: user.id,
    assigned_at: nowIST(),
    created_at: new Date().toISOString()
  };
}

async function getDuplicateRows() {
  const [activeLeads, disqualifiedLeads] = await Promise.all([
    getTableData('Leads'),
    getTableData('Disqualified_Leads')
  ]);
  return { activeLeads, disqualifiedLeads };
}

export async function getTelecallerInitialPayload(currentUserId = '', forceRefresh = false, sessionToken = '') {
  const user = await requireTelecaller(sessionToken, currentUserId);
  return await loadTelecallerState(user);
}

export async function syncTelecallerPortalData(currentUserId = '', clientVersion = '', sessionToken = '') {
  const user = await requireTelecaller(sessionToken, currentUserId);
  const state = await loadTelecallerState(user);
  if (clientVersion && clientVersion === state.mutationVersion) {
    return {
      success: true,
      unchanged: true,
      mutationVersion: state.mutationVersion,
      versionToken: state.versionToken
    };
  }
  return {
    success: true,
    state,
    mutationVersion: state.mutationVersion,
    versionToken: state.versionToken
  };
}

export async function telecallerUpdateAssignedTask(taskId, newStatus, unused = '', currentUserId = '', sessionToken = '') {
  const user = await requireTelecaller(sessionToken, currentUserId);
  const cleanTaskId = String(taskId || '').trim();
  const status = String(newStatus || '').trim();
  if (!cleanTaskId) throw new Error('Task ID is required.');
  if (!['In Progress', 'Completed'].includes(status)) throw new Error('Select a valid task status.');

  const tasks = await getTableData('Assigned_Tasks');
  const task = tasks.find((row) =>
    String(row.id || '').trim() === cleanTaskId &&
    String(row.assigned_to_emp_id || '').trim() === String(user.id || '').trim()
  );
  if (!task) throw new Error('Assigned task not found.');

  const updated = await updateRecordById('Assigned_Tasks', cleanTaskId, {
    status,
    is_completed: status === 'Completed',
    updated_at: new Date().toISOString()
  });
  if (!updated) throw new Error('Could not update task status.');
  return { success: true, task: updated };
}

export async function telecallerTransferLead(leadId, targetTelecallerId, transferReason = '', currentUserId = '', sessionToken = '') {
  const user = await requireTelecaller(sessionToken, currentUserId);
  const lead = await getLeadForTelecaller(leadId, user);
  const targetId = String(targetTelecallerId || '').trim();
  if (!targetId || targetId === String(user.id || '').trim()) {
    throw new Error('Select another active telecaller.');
  }

  const employees = (await getTableData('Employees')).filter(isEmployeeActive);
  const target = employees.find((employee) =>
    String(employee.id || '').trim() === targetId &&
    String(employee.role || '').trim().toLowerCase() === 'telecaller'
  );
  if (!target) throw new Error('Target telecaller is not active.');

  const reason = cleanText(transferReason, 'Transfer note', 500);
  const updated = await updateRecordById('Leads', lead.id, {
    assigned_telecaller_id: target.id,
    updated_at: new Date().toISOString()
  });
  if (!updated) throw new Error('Could not transfer lead.');

  try {
    await insertRecord('Interaction_Logs', makeLogRecord(lead, user, {
      interaction_type: 'Transfer',
      outcome: `Transferred to ${target.full_name || 'another telecaller'}`,
      new_status: '',
      remarks: reason
    }));
  } catch (error) {
    try {
      await updateRecordById('Leads', lead.id, {
        assigned_telecaller_id: user.id,
        updated_at: new Date().toISOString()
      });
    } catch (rollbackError) {
      throw new Error(`Lead transfer failed and ownership rollback failed: ${rollbackError.message}`);
    }
    throw error;
  }

  return { success: true, transferredLeadId: lead.id };
}

export async function telecallerLogCall(payload = {}, currentUserId = '', sessionToken = '') {
  const user = await requireTelecaller(sessionToken, currentUserId);
  assertPayload(payload, 'Call details');
  const lead = await getLeadForTelecaller(payload.lead_id, user);
  const outcome = cleanText(payload.outcome, 'Call outcome', 240, true);
  const status = validateLeadStatus(payload.new_status, new Set([
    'Contacted', 'Follow-up', 'Interested', 'Site Visit Scheduled', 'Lost'
  ]));
  const remarks = cleanText(payload.remarks, 'Conversation notes', 2000, true);
  const isSiteVisit = status === 'Site Visit Scheduled';
  const siteVisitAt = isSiteVisit
    ? validateDateTime(payload.site_visit_at, 'Site visit date and time', true)
    : String(lead.site_visit_at || '');
  const nextFollowupAt = isSiteVisit || status === 'Lost'
    ? ''
    : validateDateTime(payload.next_followup_at, 'Next follow-up date and time');

  let assignedSalesId = String(payload.assigned_sales_id || '').trim();
  let assignedSalesRep = null;
  if (isSiteVisit) {
    const activeEmployees = (await getTableData('Employees')).filter(isEmployeeActive);
    const salesReps = activeEmployees.filter((employee) => String(employee.role || '').toLowerCase() === 'sales');
    if (assignedSalesId) {
      assignedSalesRep = salesReps.find((employee) => String(employee.id || '').trim() === assignedSalesId) || null;
      if (!assignedSalesRep) throw new Error('Selected field sales employee is not active.');
    } else {
      assignedSalesRep = chooseSalesRep(lead.location, salesReps);
      assignedSalesId = assignedSalesRep ? String(assignedSalesRep.id) : '';
    }
  } else {
    assignedSalesId = String(lead.assigned_sales_id || '');
  }

  const leadPatch = {
    lead_status: status,
    next_followup_at: nextFollowupAt || null,
    site_visit_at: siteVisitAt || null,
    assigned_sales_id: assignedSalesId || null,
    updated_at: new Date().toISOString()
  };
  const updatedLead = await updateRecordById('Leads', lead.id, leadPatch);
  if (!updatedLead) throw new Error('Could not update lead after call.');

  const log = makeLogRecord(lead, user, {
    outcome,
    new_status: status,
    next_followup_at: nextFollowupAt,
    remarks
  });
  try {
    await insertRecord('Interaction_Logs', log);
  } catch (error) {
    try {
      const rollbackPatch = {
        lead_status: lead.lead_status,
        next_followup_at: lead.next_followup_at || null,
        site_visit_at: lead.site_visit_at || null,
        assigned_sales_id: lead.assigned_sales_id || null
      };
      if (lead.updated_at) rollbackPatch.updated_at = lead.updated_at;
      await updateRecordById('Leads', lead.id, rollbackPatch);
    } catch (rollbackError) {
      throw new Error(`Call log failed and lead rollback failed: ${rollbackError.message}`);
    }
    throw error;
  }

  return {
    success: true,
    lead: await enrichLeadForClient({ ...lead, ...updatedLead }),
    log,
    assignedSalesRep: assignedSalesRep
      ? { id: assignedSalesRep.id, full_name: assignedSalesRep.full_name }
      : null
  };
}

export async function telecallerCreateLead(payload = {}, currentUserId = '', sessionToken = '') {
  const user = await requireTelecaller(sessionToken, currentUserId);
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

  const amount = parseBillAmount(fields.monthly_electricity_bill);
  if (amount !== null && amount < 500) {
    const disqualifiedLead = await insertRecord(
      'Disqualified_Leads',
      makeDisqualifiedRecord(fields, user, 'Monthly electricity bill is below ₹500.')
    );
    return { success: true, disqualifiedLead };
  }

  const lead = await insertRecord('Leads', makeLeadRecord(fields, user));
  return { success: true, lead: await enrichLeadForClient(lead) };
}

export async function telecallerUpdateLead(leadId, payload = {}, currentUserId = '', sessionToken = '') {
  const user = await requireTelecaller(sessionToken, currentUserId);
  assertPayload(payload, 'Lead updates');
  const lead = await getLeadForTelecaller(leadId, user);
  const fields = buildLeadFields({ ...lead, ...payload }, { allowMissingBill: true });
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
  return { success: true, lead: await enrichLeadForClient({ ...lead, ...updated }) };
}

export async function telecallerArchiveLead(leadId, reason = '', currentUserId = '', sessionToken = '') {
  const user = await requireTelecaller(sessionToken, currentUserId);
  const lead = await getLeadForTelecaller(leadId, user);
  const archivedReason = cleanText(reason, 'Archive reason', 500, true);
  const archived = await insertRecord('Archived_Leads', {
    ...lead,
    archived_reason: archivedReason,
    archived_by_name: user.full_name || 'Telecaller',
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

export async function telecallerBulkImport(payloadRows = [], currentUserId = '', sessionToken = '') {
  const user = await requireTelecaller(sessionToken, currentUserId);
  if (!Array.isArray(payloadRows) || !payloadRows.length) throw new Error('Import rows are required.');

  const { activeLeads, disqualifiedLeads } = await getDuplicateRows();
  const knownMobiles = new Set(
    [...activeLeads, ...disqualifiedLeads]
      .map((lead) => normalizeMobileKey(lead.mobile_number))
      .filter(Boolean)
  );
  let insertedCount = 0;
  let disqualifiedCount = 0;
  let duplicateCount = 0;
  const errors = [];

  for (let index = 0; index < payloadRows.length; index += 1) {
    const row = payloadRows[index];
    try {
      assertPayload(row, `Import row ${index + 1}`);
      const fields = buildLeadFields(row, { allowIncomplete: true });
      const mobileKey = normalizeMobileKey(fields.mobile_number);
      if (mobileKey && knownMobiles.has(mobileKey)) {
        duplicateCount += 1;
        continue;
      }

      const amount = parseBillAmount(fields.monthly_electricity_bill);
      const isDisqualified = Boolean(
        row.disqualify ||
        !fields.customer_name ||
        !normalizeMobile(fields.mobile_number) ||
        (amount !== null && amount < 500)
      );
      if (isDisqualified) {
        let reason = cleanText(row.disqualification_reason, 'Disqualification reason', 240);
        if (!reason) {
          if (!fields.customer_name) reason = 'Missing customer name.';
          else if (!normalizeMobile(fields.mobile_number)) reason = 'Invalid or missing mobile number.';
          else reason = 'Monthly electricity bill is below ₹500.';
        }
        await insertRecord('Disqualified_Leads', makeDisqualifiedRecord(fields, user, reason));
        disqualifiedCount += 1;
      } else {
        await insertRecord('Leads', makeLeadRecord(fields, user));
        insertedCount += 1;
      }
      if (mobileKey) knownMobiles.add(mobileKey);
    } catch (error) {
      errors.push({ row: index + 1, error: error && error.message ? error.message : String(error) });
    }
  }

  const state = await loadTelecallerState(user);
  return {
    success: true,
    state,
    insertedCount,
    disqualifiedCount,
    duplicateCount,
    failedCount: errors.length,
    errors
  };
}

export async function telecallerRequalifyLead(disqualifiedId, payload = {}, currentUserId = '', sessionToken = '') {
  const user = await requireTelecaller(sessionToken, currentUserId);
  assertPayload(payload, 'Requalification details');
  const disqualifiedLead = await getDisqualifiedLeadForTelecaller(disqualifiedId, user);
  const fields = buildLeadFields({
    ...disqualifiedLead,
    customer_name: payload.customer_name,
    mobile_number: payload.mobile_number,
    location: payload.location,
    monthly_electricity_bill: payload.monthly_electricity_bill,
    system_capacity_kw: payload.system_capacity_kw,
    solar_requirements: payload.remarks || payload.notes || disqualifiedLead.notes
  });
  const amount = parseBillAmount(fields.monthly_electricity_bill);
  if (amount === null || amount < 500) {
    return { success: false, error: 'A monthly electricity bill of at least ₹500 is required to re-qualify.' };
  }

  const { activeLeads, disqualifiedLeads } = await getDuplicateRows();
  const duplicate = findDuplicate(fields.mobile_number, activeLeads, disqualifiedLeads, String(disqualifiedLead.id));
  if (duplicate) {
    return {
      success: false,
      error: `A lead with this mobile number already exists${duplicate.lead_code ? ` (${duplicate.lead_code})` : ''}.`
    };
  }

  const leadStatus = validateLeadStatus(payload.lead_status, new Set(['Contacted', 'Follow-up', 'Interested']));
  const lead = {
    id: disqualifiedLead.id,
    lead_code: disqualifiedLead.lead_code || createLeadCode(String(disqualifiedLead.id)),
    ...fields,
    lead_status: leadStatus,
    assigned_telecaller_id: user.id,
    assigned_sales_id: null,
    next_followup_at: null,
    site_visit_at: null,
    created_at: disqualifiedLead.created_at || new Date().toISOString(),
    updated_at: new Date().toISOString()
  };
  const updatedDisqualified = await updateRecordById('Disqualified_Leads', disqualifiedLead.id, {
    ...fields,
    status: 'Re-Qualified',
    notes: fields.solar_requirements
  });
  if (!updatedDisqualified) throw new Error('Could not update the disqualified lead.');

  let createdLead;
  try {
    createdLead = await insertRecord('Leads', lead);
    const log = makeLogRecord(createdLead, user, {
      interaction_type: 'Re-Qualification',
      outcome: 'Re-qualified lead',
      new_status: leadStatus,
      remarks: fields.solar_requirements
    });
    await insertRecord('Interaction_Logs', log);
    return {
      success: true,
      lead: await enrichLeadForClient(createdLead),
      disqualifiedLead: { ...disqualifiedLead, ...updatedDisqualified, status: 'Re-Qualified' },
      log
    };
  } catch (error) {
    const rollbackErrors = [];
    if (createdLead) {
      try {
        await deleteRecordById('Leads', disqualifiedLead.id);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError.message);
      }
    }
    try {
      await updateRecordById('Disqualified_Leads', disqualifiedLead.id, disqualifiedLead);
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError.message);
    }
    if (rollbackErrors.length) {
      throw new Error(`Requalification failed and rollback failed: ${rollbackErrors.join('; ')}`);
    }
    throw error;
  }
}

export async function telecallerUpdateDisqualifiedLead(disqualifiedId, payload = {}, currentUserId = '', sessionToken = '') {
  const user = await requireTelecaller(sessionToken, currentUserId);
  assertPayload(payload, 'Disqualified lead update');
  const lead = await getDisqualifiedLeadForTelecaller(disqualifiedId, user);
  const fields = buildLeadFields({
    ...lead,
    customer_name: payload.customer_name,
    mobile_number: payload.mobile_number,
    location: payload.location,
    monthly_electricity_bill: payload.monthly_electricity_bill
  });
  const mobile = normalizeMobile(fields.mobile_number);
  if (mobile) fields.mobile_number = mobile;
  const { activeLeads, disqualifiedLeads } = await getDuplicateRows();
  const duplicate = findDuplicate(fields.mobile_number, activeLeads, disqualifiedLeads, String(lead.id));
  if (duplicate) {
    return {
      success: false,
      error: `A lead with this mobile number already exists${duplicate.lead_code ? ` (${duplicate.lead_code})` : ''}.`
    };
  }
  const status = cleanText(payload.status || 'Called - Still Unqualified', 'Status', 100);
  const notes = cleanText(payload.notes || payload.remarks, 'Call notes', 2000, true);
  const updated = await updateRecordById('Disqualified_Leads', lead.id, {
    ...fields,
    status,
    notes
  });
  if (!updated) throw new Error('Could not update disqualified lead notes.');
  return { success: true, disqualifiedLead: { ...lead, ...updated } };
}
