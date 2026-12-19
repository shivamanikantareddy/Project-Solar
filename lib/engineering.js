import { createHash } from 'node:crypto';
import { requireKypasSession } from './auth.js';
import { getTableData, nowIST, updateRecordById } from './db.js';

const ENGINEERING_ROLES = new Set(['quotation', 'design']);
const DELIVERABLE_STATUSES = new Set(['Pending', 'In Progress', 'Ready for Review']);

async function requireEngineering(sessionToken, currentUserId = '', requestedRole = '') {
  const user = await requireKypasSession(sessionToken, [...ENGINEERING_ROLES]);
  const role = String(user.role || '').trim().toLowerCase();
  const requestedId = String(currentUserId || '').trim();
  if (requestedId && requestedId !== String(user.id || '').trim()) {
    throw new Error('The active session does not match this engineering employee.');
  }
  if (requestedRole && requestedRole !== role) {
    throw new Error(`Access denied: this action is restricted to the ${requestedRole} desk.`);
  }
  return user;
}

function isTaskForRole(task, role) {
  const type = String(task.task_type || '').trim().toLowerCase();
  return role === 'quotation' ? type.includes('quot') : type.includes('design');
}

function normalizeDeliverables(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return {
      files: Array.isArray(value.files) ? value.files : [],
      video: value.video && typeof value.video === 'object' ? value.video : null
    };
  }
  return { files: [], video: null };
}

function validateExternalUrl(value) {
  const url = String(value || '').trim();
  if (!url) return '';
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Deliverable URL must be a valid HTTPS link.');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('Deliverable URL must be a safe HTTPS link.');
  }
  return url;
}

function validateDeliverables(value) {
  const deliverables = normalizeDeliverables(value);
  return {
    files: deliverables.files.map((file) => {
      if (!file || typeof file !== 'object') throw new Error('Deliverable files must include valid links.');
      return { ...file, url: validateExternalUrl(file.url) };
    }),
    video: deliverables.video
      ? { ...deliverables.video, url: validateExternalUrl(deliverables.video.url) }
      : null
  };
}

function makeVersionToken(state) {
  return createHash('sha256')
    .update(JSON.stringify([state.tasks, state.assignedTasks, state.kpis]))
    .digest('hex')
    .slice(0, 24);
}

async function loadEngineeringState(user) {
  const role = String(user.role || '').trim().toLowerCase();
  const [leads, surveys, handovers, assignedTasks, employees] = await Promise.all([
    getTableData('Leads'),
    getTableData('Site_Surveys'),
    getTableData('Task_Handovers'),
    getTableData('Assigned_Tasks'),
    getTableData('Employees')
  ]);
  const employeeId = String(user.id || '').trim();
  const leadsById = new Map((leads || []).map((lead) => [String(lead.id || '').trim(), lead]));
  const employeesById = new Map((employees || []).map((employee) => [String(employee.id || '').trim(), employee]));
  const surveysByLead = new Map();
  for (const survey of surveys || []) {
    const leadId = String(survey.lead_id || '').trim();
    const previous = surveysByLead.get(leadId);
    if (leadId && (!previous || Date.parse(survey.updated_at || survey.created_at || '') >=
      Date.parse(previous.updated_at || previous.created_at || ''))) {
      surveysByLead.set(leadId, survey);
    }
  }
  const tasks = (handovers || [])
    .filter((task) =>
      isTaskForRole(task, role) &&
      String(task.assigned_to_emp_id || '').trim() === employeeId
    )
    .map((task) => {
      const lead = leadsById.get(String(task.lead_id || '').trim()) || null;
      const salesEmployee = lead && employeesById.get(String(lead.assigned_sales_id || '').trim());
      const status = String(task.status || 'Pending');
      const createdAt = Date.parse(task.created_at || '') || Date.now();
      const ageHours = Math.max(0, (Date.now() - createdAt) / 3_600_000);
      return {
        ...task,
        task_type: role === 'quotation' ? 'Quotation' : 'Design',
        lead_code: task.lead_code || (lead && lead.lead_code) || '',
        lead,
        latestSurvey: surveysByLead.get(String(task.lead_id || '').trim()) || null,
        sales_exec_name: (salesEmployee && salesEmployee.full_name) || '',
        deliverables: normalizeDeliverables(task.deliverables),
        is_approved: status === 'Approved',
        is_handed_over: status === 'Ready for Review' || status === 'Approved',
        age_hours: Math.round(ageHours),
        is_overdue: ageHours >= 72 && !['Ready for Review', 'Approved'].includes(status)
      };
    })
    .sort((a, b) => Date.parse(b.created_at || '') - Date.parse(a.created_at || ''));
  const myAssignedTasks = (assignedTasks || []).filter((task) =>
    String(task.assigned_to_emp_id || '').trim() === employeeId
  );
  const kpis = {
    total: tasks.length,
    pending: tasks.filter((task) => ['Pending', 'Revision Requested'].includes(task.status)).length,
    inProgress: tasks.filter((task) => task.status === 'In Progress').length,
    handedOver: tasks.filter((task) => ['Ready for Review', 'Approved'].includes(task.status)).length
  };
  const state = {
    success: true,
    tasks,
    assignedTasks: myAssignedTasks,
    openAssignedTasksCount: myAssignedTasks.filter((task) =>
      task.is_completed !== true && String(task.status || '').toLowerCase() !== 'completed'
    ).length,
    kpis,
    serverTimeIST: nowIST()
  };
  state.versionToken = makeVersionToken(state);
  return state;
}

export async function getEngineeringInitialPayload(
  currentUserId = '',
  requestedRole = '',
  forceRefresh = false,
  sessionToken = ''
) {
  const role = String(requestedRole || '').trim().toLowerCase();
  if (!ENGINEERING_ROLES.has(role)) throw new Error('Select a valid engineering desk.');
  const user = await requireEngineering(sessionToken, currentUserId, role);
  return loadEngineeringState(user);
}

export async function syncEngineeringPortalData(
  currentUserId = '',
  requestedRole = '',
  clientVersion = '',
  sessionToken = ''
) {
  const role = String(requestedRole || '').trim().toLowerCase();
  if (!ENGINEERING_ROLES.has(role)) throw new Error('Select a valid engineering desk.');
  const user = await requireEngineering(sessionToken, currentUserId, role);
  const state = await loadEngineeringState(user);
  if (clientVersion && clientVersion === state.versionToken) {
    return { success: true, unchanged: true, versionToken: state.versionToken };
  }
  return { success: true, data: state, versionToken: state.versionToken };
}

export async function updateEngineeringAssignedTaskStatus(
  taskId,
  nextStatus,
  unused = '',
  currentUserId = '',
  sessionToken = ''
) {
  const user = await requireEngineering(sessionToken, currentUserId);
  const status = String(nextStatus || '').trim();
  if (!['Pending', 'Completed'].includes(status)) throw new Error('Select a valid assigned-task status.');
  const id = String(taskId || '').trim();
  if (!id) throw new Error('Task ID is required.');
  const task = (await getTableData('Assigned_Tasks')).find((row) =>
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
  const state = await loadEngineeringState(user);
  return {
    success: true,
    task: updated,
    assignedTasks: state.assignedTasks,
    openAssignedTasksCount: state.openAssignedTasksCount,
    versionToken: state.versionToken
  };
}

export async function updateEngineeringDeliverable(payload = {}, currentUserId = '', sessionToken = '') {
  const user = await requireEngineering(sessionToken, currentUserId);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Deliverable details are required.');
  }
  const role = String(payload.role || '').trim().toLowerCase();
  if (!ENGINEERING_ROLES.has(role) || role !== String(user.role || '').trim().toLowerCase()) {
    throw new Error('This task is not assigned to your engineering desk.');
  }
  const taskId = String(payload.taskId || '').trim();
  if (!taskId) throw new Error('Task ID is required.');
  const task = (await getTableData('Task_Handovers')).find((row) =>
    String(row.id || '').trim() === taskId &&
    String(row.assigned_to_emp_id || '').trim() === String(user.id || '').trim() &&
    isTaskForRole(row, role)
  );
  if (!task) throw new Error('Deliverable task not found in your assigned queue.');
  const status = String(payload.status || '').trim();
  if (!DELIVERABLE_STATUSES.has(status)) throw new Error('Select a valid handover status.');
  const externalUrl = validateExternalUrl(payload.externalUrl);
  const deliverables = validateDeliverables(payload.deliverables);
  const hasDeliverable = Boolean(
    externalUrl ||
    (Array.isArray(deliverables.files) && deliverables.files.some((file) => file && file.url)) ||
    (deliverables.video && deliverables.video.url)
  );
  if (status === 'Ready for Review' && !hasDeliverable && !task.external_url) {
    throw new Error('Add a deliverable link before handing this task to Sales for review.');
  }
  const remarks = String(payload.remarks || '').replace(/[\u0000-\u001F\u007F]/g, ' ').trim();
  if (remarks.length > 2000) throw new Error('Remarks must be 2000 characters or fewer.');
  const updated = await updateRecordById('Task_Handovers', taskId, {
    status,
    external_url: externalUrl || task.external_url || '',
    deliverables,
    remarks,
    updated_at: new Date().toISOString()
  });
  if (!updated) throw new Error('Could not update the deliverable.');
  const state = await loadEngineeringState(user);
  return { success: true, data: state, task: updated };
}
