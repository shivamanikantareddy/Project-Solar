import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  AUTH_CONFIG,
  computePinHash,
  requireKypasSession,
  sanitizeEmployee,
  isEmployeeActive
} from './auth.js';
import { getTableData, insertRecord, nowIST, supabase, todayDateStrIST, updateRecordById } from './db.js';

function toNum(v) {
  const n = Number(String(v ?? '').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

export function sanitizeManagerEmployee(employee) {
  const sanitized = sanitizeEmployee(employee);
  if (!sanitized) return null;
  return {
    ...sanitized,
    pin_display: String(employee.pin_display || '').trim()
  };
}

function cleanLeadText(value, fieldName, maxLength) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > maxLength) {
    throw new Error(`${fieldName} must be ${maxLength} characters or fewer.`);
  }
  return text;
}

function normalizeLeadMobile(value) {
  let digits = String(value ?? '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? digits : '';
}

function parseOptionalLeadNumber(value, fieldName) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const number = Number(raw.replace(/[₹,\s]/g, ''));
  if (!Number.isFinite(number) || number < 0) {
    throw new Error(`${fieldName} must be a non-negative number.`);
  }
  return number;
}

function validateSiteVisitAt(value) {
  const siteVisitAt = cleanLeadText(value, 'Site visit date and time', 32);
  if (!siteVisitAt) return '';
  const match = siteVisitAt.match(/^(\d{4})-(\d{2})-(\d{2})(?: ([01]\d|2[0-3]):([0-5]\d))?$/);
  if (!match) {
    throw new Error('Site visit date and time must use YYYY-MM-DD or YYYY-MM-DD HH:mm format.');
  }
  const [, year, month, day] = match;
  const parsedDate = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (
    parsedDate.getUTCFullYear() !== Number(year) ||
    parsedDate.getUTCMonth() !== Number(month) - 1 ||
    parsedDate.getUTCDate() !== Number(day)
  ) {
    throw new Error('Site visit date is invalid.');
  }
  return siteVisitAt;
}

const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const STANDARD_LEAD_SOURCES = [
  'Facebook',
  'Facebook / Meta Ads',
  'Field Visit / Walk-in',
  'Cold Outreach',
  'Direct',
  'Inbound Call',
  'Bulk Import',
  'Customer Referral'
];
const INDIVIDUAL_LEAD_STAGE_ORDER = [
  'New',
  'Contacted',
  'Follow-up',
  'Interested',
  'Site Visit Scheduled',
  'Quote / Design Required',
  'Negotiation',
  'Won',
  'Lost'
];
const MANAGER_PIPELINE_STATUS_ORDER = [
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
];

function getIstTimestamp(row, field) {
  const ms = Number(row[`${field}_ms`]);
  if (Number.isFinite(ms) && ms > 0) return ms;

  const raw = String(row[`${field}_at`] || row[`${field}_date_ist`] || '').trim();
  if (!raw) return 0;
  const naiveIst = raw.match(/^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?$/);
  const normalized = naiveIst
    ? `${raw.replace(' ', 'T')}${raw.length === 10 ? 'T00:00:00' : ''}+05:30`
    : raw;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
}

function getPeriodWindow(granularity, periodOffset) {
  const supported = ['daily', 'weekly', 'monthly', 'yearly', 'all'];
  const unit = supported.includes(String(granularity).toLowerCase())
    ? String(granularity).toLowerCase()
    : 'monthly';
  const offset = Number(periodOffset) || 0;
  const now = Date.now();
  const localNow = new Date(now + IST_OFFSET_MS);
  const year = localNow.getUTCFullYear();
  const month = localNow.getUTCMonth();
  const day = localNow.getUTCDate();
  const currentDate = Date.UTC(year, month, day);
  const formatDate = (ms, options = {}) => new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    ...options
  }).format(new Date(ms));

  if (unit === 'all') {
    return {
      granularity: unit,
      offset: 0,
      startMs: 0,
      endMs: now,
      label: 'All Time',
      startIST: 'All Time',
      endIST: formatDate(now)
    };
  }

  let localStart;
  if (unit === 'daily') {
    localStart = currentDate + offset * DAY_MS;
  } else if (unit === 'weekly') {
    const weekday = new Date(currentDate).getUTCDay();
    localStart = currentDate - ((weekday + 6) % 7) * DAY_MS + offset * 7 * DAY_MS;
  } else if (unit === 'yearly') {
    localStart = Date.UTC(year + offset, 0, 1);
  } else {
    localStart = Date.UTC(year, month + offset, 1);
  }

  const startDate = new Date(localStart);
  let nextLocalStart;
  if (unit === 'daily') nextLocalStart = localStart + DAY_MS;
  else if (unit === 'weekly') nextLocalStart = localStart + 7 * DAY_MS;
  else if (unit === 'yearly') nextLocalStart = Date.UTC(startDate.getUTCFullYear() + 1, 0, 1);
  else nextLocalStart = Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth() + 1, 1);

  const startMs = localStart - IST_OFFSET_MS;
  const endMs = nextLocalStart - IST_OFFSET_MS - 1;
  const startIST = formatDate(startMs);
  const endIST = formatDate(endMs);
  const label = unit === 'monthly'
    ? formatDate(startMs, { day: undefined, month: 'long' })
    : (unit === 'yearly' ? String(startDate.getUTCFullYear()) : `${startIST} – ${endIST}`);
  const subLabel = unit === 'daily'
    ? formatDate(startMs - DAY_MS)
    : (unit === 'weekly'
      ? `${formatDate(startMs - 7 * DAY_MS)} – ${formatDate(startMs - DAY_MS)}`
      : (unit === 'yearly'
        ? String(startDate.getUTCFullYear() - 1)
        : formatDate(
          Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth() - 1, 1) - IST_OFFSET_MS,
          { day: undefined, month: 'long' }
        )));

  return { granularity: unit, offset, startMs, endMs, label, startIST, endIST, subLabel };
}

function buildVersionToken(leads, surveys, handovers, employees, interactionLogs = []) {
  return createHash('sha256')
    .update(JSON.stringify([leads, surveys, handovers, employees, interactionLogs]))
    .digest('hex');
}

function normalizeEmployeeRole(role) {
  const normalized = String(role || '')
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ');
  const aliases = {
    'field sales': 'sales',
    'sales representative': 'sales',
    'tele caller': 'telecaller',
    'quotation desk': 'quotation',
    'quotation specialist': 'quotation',
    '3d design desk': 'design',
    '3d designer': 'design',
    'design specialist': 'design'
  };
  return aliases[normalized] || normalized;
}

export function getManagerLeadStatuses(leads) {
  const statuses = [...new Set((Array.isArray(leads) ? leads : [])
    .map((lead) => String(lead.lead_status || 'New').trim())
    .filter(Boolean))];
  const standardStatuses = new Set(MANAGER_PIPELINE_STATUS_ORDER.map((status) => status.toLowerCase()));
  const extraStatuses = statuses
    .filter((status) => !standardStatuses.has(status.toLowerCase()))
    .sort((a, b) => a.localeCompare(b));
  return [...MANAGER_PIPELINE_STATUS_ORDER, ...extraStatuses];
}

function isConnectedInteraction(log) {
  const outcome = String(log.outcome || '').trim().toLowerCase();
  return outcome.startsWith('connected') || outcome === 'site visit scheduled';
}

function isSiteVisitInteraction(log) {
  return String(log.new_status || '').trim().toLowerCase() === 'site visit scheduled' ||
    String(log.outcome || '').trim().toLowerCase() === 'site visit scheduled';
}

function isCompletedHandover(task) {
  if (typeof task.is_completed === 'boolean') return task.is_completed;
  return ['ready for review', 'approved', 'completed']
    .includes(String(task.status || '').trim().toLowerCase());
}

function getHandoverCompletedTimestamp(task) {
  return getIstTimestamp(task, 'completed') ||
    getIstTimestamp(task, 'updated') ||
    getIstTimestamp(task, 'created');
}

function isTimestampInWindow(timestamp, window) {
  return window.granularity === 'all' ||
    (timestamp >= window.startMs && timestamp <= window.endMs);
}

function getSiteVisitCount(leads, interactionLogs, isInWindow) {
  const visitLeadIds = new Set();
  const leadIdByReference = new Map();
  leads.forEach((lead, index) => {
    const leadId = String(lead.id || lead.lead_code || `lead-${index}`);
    [lead.id, lead.lead_code].filter(Boolean).forEach((ref) => {
      leadIdByReference.set(String(ref), leadId);
    });
    const visitAt = getIstTimestamp(lead, 'site_visit');
    const status = String(lead.lead_status || '').trim().toLowerCase();
    const statusChangedAt = getIstTimestamp(lead, 'updated') || getIstTimestamp(lead, 'created');
    const visitTimestamp = visitAt || (status === 'site visit scheduled' ? statusChangedAt : 0);
    if (visitTimestamp > 0 && isInWindow(visitTimestamp)) {
      visitLeadIds.add(leadId);
    }
  });
  interactionLogs.forEach((log, index) => {
    const timestamp = getIstTimestamp(log, 'created');
    if (!isSiteVisitInteraction(log) || !timestamp || !isInWindow(timestamp)) return;
    const ref = String(log.lead_id || log.lead_code || log.id || `visit-${index}`);
    visitLeadIds.add(leadIdByReference.get(ref) || ref);
  });
  return visitLeadIds.size;
}

function getActivePipelineSnapshotAt(leads, interactionLogs, endMs) {
  const latestStatusByLead = new Map();
  interactionLogs.forEach((log) => {
    const timestamp = getIstTimestamp(log, 'created');
    const status = String(log.new_status || '').trim();
    if (!timestamp || timestamp > endMs || !status) return;
    const refs = [log.lead_id, log.lead_code].filter(Boolean).map(String);
    refs.forEach((ref) => {
      const current = latestStatusByLead.get(ref);
      if (!current || timestamp > current.timestamp) {
        latestStatusByLead.set(ref, { status, timestamp });
      }
    });
  });

  return leads.reduce((snapshot, lead) => {
    const createdAt = getIstTimestamp(lead, 'created');
    if (!createdAt || createdAt > endMs) return snapshot;

    const currentStatus = String(lead.lead_status || 'New').trim() || 'New';
    const leadRefs = [lead.id, lead.lead_code].filter(Boolean).map(String);
    const history = leadRefs
      .map((ref) => latestStatusByLead.get(ref))
      .filter(Boolean)
      .sort((a, b) => b.timestamp - a.timestamp)[0];
    const updatedAt = getIstTimestamp(lead, 'updated');
    const siteVisitAt = getIstTimestamp(lead, 'site_visit');
    const statusAtEnd = history
      ? history.status
      : (updatedAt > endMs
        ? (siteVisitAt > 0 && siteVisitAt <= endMs ? 'Site Visit Scheduled' : 'New')
        : currentStatus);
    if (['won', 'lost'].includes(statusAtEnd.toLowerCase())) return snapshot;
    snapshot.count += 1;
    snapshot.kw += toNum(lead.system_capacity_kw);
    return snapshot;
  }, { count: 0, kw: 0 });
}

function getComparisonLabel(period) {
  if (!period) return '';
  if (period.granularity === 'monthly') {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      month: 'short',
      year: 'numeric'
    }).format(new Date(period.startMs));
  }
  if (period.granularity === 'daily') return period.startIST;
  return period.label;
}

function buildPercentDelta(current, previous, comparisonLabel) {
  if (!comparisonLabel) return { tone: 'neutral', text: 'Lifetime total' };
  if (previous <= 0) {
    return current > 0
      ? { tone: 'positive', text: `↑ New vs ${comparisonLabel}` }
      : { tone: 'neutral', text: `→ 0% vs ${comparisonLabel}` };
  }
  const change = ((current - previous) / Math.abs(previous)) * 100;
  if (!Number.isFinite(change)) return { tone: 'neutral', text: `No comparison vs ${comparisonLabel}` };
  const direction = change > 0 ? '↑' : (change < 0 ? '↓' : '→');
  return {
    tone: change > 0 ? 'positive' : (change < 0 ? 'negative' : 'neutral'),
    text: `${direction} ${Math.abs(change).toFixed(1)}% vs ${comparisonLabel}`
  };
}

function formatCompactInr(value) {
  const amount = Math.abs(value);
  if (amount >= 10000000) return `₹${(amount / 10000000).toFixed(2)} Cr`;
  if (amount >= 100000) return `₹${(amount / 100000).toFixed(2)} L`;
  return `₹${Math.round(amount).toLocaleString('en-IN')}`;
}

function buildCurrencyDelta(current, previous, comparisonLabel) {
  if (!comparisonLabel) return { tone: 'neutral', text: 'Lifetime total' };
  const change = current - previous;
  if (change === 0) return { tone: 'neutral', text: `→ ₹0 vs ${comparisonLabel}` };
  const direction = change > 0 ? '↑' : '↓';
  const sign = change < 0 ? '-' : '';
  return {
    tone: change > 0 ? 'positive' : 'negative',
    text: `${direction} ${sign}${formatCompactInr(change)} vs ${comparisonLabel}`
  };
}

function getTrendBuckets(period) {
  const formatLabel = (timestamp, options) => new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    ...options
  }).format(new Date(timestamp));

  if (period.granularity === 'daily') {
    const localEnd = new Date(period.endMs + IST_OFFSET_MS);
    const dayStartLocal = Date.UTC(
      localEnd.getUTCFullYear(),
      localEnd.getUTCMonth(),
      localEnd.getUTCDate()
    );
    const hourMs = 60 * 60 * 1000;
    return Array.from({ length: 24 }, (_, hour) => {
      const startMs = dayStartLocal + hour * hourMs - IST_OFFSET_MS;
      return {
        startMs,
        endMs: startMs + hourMs,
        label: formatLabel(startMs, { hour: 'numeric', hour12: true })
      };
    });
  }

  if (period.granularity === 'weekly' || period.granularity === 'monthly') {
    const dayCount = Math.ceil((period.endMs + 1 - period.startMs) / DAY_MS);
    return Array.from({ length: dayCount }, (_, day) => {
      const startMs = period.startMs + day * DAY_MS;
      return {
        startMs,
        endMs: Math.min(startMs + DAY_MS, period.endMs + 1),
        label: formatLabel(startMs, { day: '2-digit', month: 'short' })
      };
    });
  }

  const startLocal = period.granularity === 'yearly'
    ? new Date(period.startMs + IST_OFFSET_MS)
    : new Date(period.endMs + IST_OFFSET_MS);
  const year = startLocal.getUTCFullYear();
  const month = startLocal.getUTCMonth();
  const firstMonth = period.granularity === 'yearly' ? 0 : month - 11;
  return Array.from({ length: 12 }, (_, index) => {
    const monthStartLocal = Date.UTC(year, firstMonth + index, 1);
    const nextMonthStartLocal = Date.UTC(year, firstMonth + index + 1, 1);
    const startMs = monthStartLocal - IST_OFFSET_MS;
    return {
      startMs,
      endMs: nextMonthStartLocal - IST_OFFSET_MS,
      label: formatLabel(startMs, { month: 'short' })
    };
  });
}

function normalizeStageLabel(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s*\/\s*/g, ' / ')
    .replace(/\s+/g, ' ');
}

function buildManagerStatusGroups(leads) {
  const groups = [
    { key: 'telecalling', label: 'Telecalling Queue', color: '#2563EB' },
    { key: 'field_visits', label: 'Site Visits & Surveys', color: '#6366F1' },
    { key: 'desks', label: 'Quote & 3D Desks', color: '#F59E0B' },
    { key: 'closing', label: 'Negotiation & Won', color: '#10B981' }
  ];
  const stageToGroup = new Map([
    ['new', 'telecalling'],
    ['contacted', 'telecalling'],
    ['follow up', 'telecalling'],
    ['interested', 'field_visits'],
    ['site visit scheduled', 'field_visits'],
    ['quotation required', 'desks'],
    ['design required', 'desks'],
    ['quote / design required', 'desks'],
    ['negotiation', 'closing'],
    ['won', 'closing']
  ]);
  const counts = new Map(groups.map((group) => [group.key, 0]));
  let otherCount = 0;

  leads.forEach((lead) => {
    const stage = normalizeStageLabel(lead.lead_status || 'New');
    if (stage === 'lost') return;
    const groupKey = stageToGroup.get(stage);
    if (groupKey) counts.set(groupKey, counts.get(groupKey) + 1);
    else otherCount += 1;
  });

  const total = [...counts.values()].reduce((sum, count) => sum + count, otherCount);
  const statusGroups = groups.map((group) => ({
    ...group,
    count: counts.get(group.key),
    pct: total ? Number(((counts.get(group.key) / total) * 100).toFixed(1)) : 0
  }));
  if (otherCount) {
    statusGroups.push({
      key: 'other',
      label: 'Other Active Stages',
      color: '#64748B',
      count: otherCount,
      pct: total ? Number(((otherCount / total) * 100).toFixed(1)) : 0
    });
  }
  return { statusGroups, total };
}

function formatActivityTime(timestamp, includeYear = false) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date(timestamp)).map((part) => [part.type, part.value]));
  const date = includeYear
    ? `${parts.year}-${parts.month}-${parts.day}`
    : `${parts.month}-${parts.day}`;
  return `${date} ${parts.hour}:${parts.minute}`;
}

function buildRecentActivities(leads, interactionLogs, handovers, employees) {
  const employeesById = new Map((Array.isArray(employees) ? employees : [])
    .map((employee) => [String(employee.id || '').trim(), employee]));
  const leadsByReference = new Map();
  leads.forEach((lead) => {
    [lead.id, lead.lead_code].filter(Boolean).forEach((ref) => {
      leadsByReference.set(String(ref), lead);
    });
  });
  const findLead = (record) =>
    leadsByReference.get(String(record.lead_id || '')) ||
    leadsByReference.get(String(record.lead_code || ''));
  const leadName = (record, lead) =>
    String(record.customer_name || (lead && lead.customer_name) || record.lead_code ||
      (lead && lead.lead_code) || 'Lead');
  const employeeName = (id, fallback = '') => {
    const employee = employeesById.get(String(id || '').trim());
    return String(fallback || (employee && employee.full_name) || '');
  };
  const now = Date.now();
  const overdueActivities = leads
    .filter((lead) =>
      !['won', 'lost'].includes(String(lead.lead_status || '').trim().toLowerCase()) &&
      getIstTimestamp(lead, 'next_followup') > 0 &&
      getIstTimestamp(lead, 'next_followup') < now
    )
    .map((lead) => {
      const timestamp = getIstTimestamp(lead, 'next_followup');
      const owner = lead.assigned_sales_name || lead.sales_name ||
        employeeName(lead.assigned_sales_id, '') ||
        lead.assigned_telecaller_name || lead.telecaller_name ||
        employeeName(lead.assigned_telecaller_id, '') || 'Unassigned';
      return {
        kind: 'overdue',
        title: `Overdue follow-up: ${leadName(lead, lead)}`,
        sub: `${toNum(lead.system_capacity_kw)} kW • Owner: ${owner}`,
        timeLabel: formatActivityTime(timestamp, true),
        timestamp,
        lead_id: lead.id || ''
      };
    })
    .sort((a, b) => a.timestamp - b.timestamp);

  const loggedActivities = (Array.isArray(interactionLogs) ? interactionLogs : [])
    .map((log) => {
      const timestamp = getIstTimestamp(log, 'created');
      if (!timestamp) return null;
      const lead = findLead(log);
      const rawType = String(log.interaction_type || '').trim();
      const type = /call|phone/i.test(rawType) ? 'Phone Call' : (rawType || 'Interaction');
      const outcome = String(log.outcome || log.new_status || 'Activity logged').trim();
      const employee = employeeName(log.employee_id, log.employee_name) || 'Team';
      return {
        kind: 'activity',
        title: `${type} — ${leadName(log, lead)}`,
        sub: `${employee}: ${outcome}`,
        timeLabel: formatActivityTime(timestamp),
        timestamp,
        lead_id: (lead && lead.id) || log.lead_id || ''
      };
    })
    .filter(Boolean);

  const taskActivities = (Array.isArray(handovers) ? handovers : [])
    .map((task) => {
      const timestamp = getIstTimestamp(task, 'updated') || getIstTimestamp(task, 'created');
      if (!timestamp) return null;
      const lead = findLead(task);
      const type = String(task.task_type || 'Desk').trim();
      const isDesign = type.toLowerCase().includes('design');
      const typeLabel = isDesign ? '3D Design' : (type.toLowerCase().includes('quot') ? 'Quotation' : type);
      const titleLabel = isDesign ? 'Design Deliverable' : `${typeLabel} Deliverable`;
      const employee = employeeName(task.assigned_to_emp_id, task.assigned_to_name || task.employee_name) || 'Desk Team';
      const capacity = toNum((lead && lead.system_capacity_kw) || task.system_capacity_kw);
      return {
        kind: 'activity',
        title: `${titleLabel} — ${leadName(task, lead)}`,
        sub: `${capacity} kW • ${employee}: ${typeLabel} status: ${String(task.status || 'Pending')}`,
        timeLabel: formatActivityTime(timestamp),
        timestamp,
        lead_id: (lead && lead.id) || task.lead_id || ''
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.timestamp - a.timestamp);

  return [
    ...overdueActivities,
    ...[...loggedActivities, ...taskActivities]
      .sort((a, b) => b.timestamp - a.timestamp)
  ].slice(0, 5);
}

export function buildLeadStageBreakdown(leads) {
  const stageLabels = new Map(INDIVIDUAL_LEAD_STAGE_ORDER.map((stage) => [
    normalizeStageLabel(stage),
    stage
  ]));
  const combinedQuoteDesignLabel = 'Quote / Design Required';
  const combinedQuoteDesignStages = new Set([
    'quotation required',
    'design required',
    'quote / design required'
  ]);
  const stageMetrics = new Map();

  for (const lead of leads) {
    const rawStage = String(lead.lead_status || 'New').trim() || 'New';
    const normalizedStage = normalizeStageLabel(rawStage);
    const stage = combinedQuoteDesignStages.has(normalizedStage)
      ? combinedQuoteDesignLabel
      : (stageLabels.get(normalizedStage) || rawStage);
    const metrics = stageMetrics.get(stage) || { stage, count: 0, kw: 0 };
    metrics.count += 1;
    metrics.kw += toNum(lead.system_capacity_kw);
    stageMetrics.set(stage, metrics);
  }

  return [...stageMetrics.values()]
    .map((metrics) => ({ ...metrics, kw: Number(metrics.kw.toFixed(2)) }))
    .sort((a, b) => {
      const aIndex = INDIVIDUAL_LEAD_STAGE_ORDER.indexOf(a.stage);
      const bIndex = INDIVIDUAL_LEAD_STAGE_ORDER.indexOf(b.stage);
      if (aIndex !== -1 || bIndex !== -1) {
        return (aIndex === -1 ? Number.MAX_SAFE_INTEGER : aIndex) -
          (bIndex === -1 ? Number.MAX_SAFE_INTEGER : bIndex);
      }
      return a.stage.localeCompare(b.stage);
    });
}

export function sortByCreatedAtDesc(rows) {
  return [...rows].sort((a, b) =>
    getIstTimestamp(b, 'created') - getIstTimestamp(a, 'created')
  );
}

function buildEmployeeScorecards(leads, periodLeads, periodWonLeads, periodSurveys, handovers, periodHandovers, periodLogs, employees, inPeriod) {
  const now = Date.now();
  return employees.map((employee) => {
    const employeeId = String(employee.id || '').trim();
    const employeeName = String(employee.full_name || '').trim().toLowerCase();
    const role = normalizeEmployeeRole(employee.role);
    const employeeLogs = periodLogs.filter((log) => {
      const logEmployeeId = String(log.employee_id || '').trim();
      return logEmployeeId
        ? logEmployeeId === employeeId
        : String(log.employee_name || '').trim().toLowerCase() === employeeName;
    });
    const employeeCallLogs = employeeLogs.filter((log) =>
      String(log.interaction_type || '').trim().toLowerCase() !== 'transfer'
    );
    const telecallerLeads = leads.filter((lead) =>
      String(lead.assigned_telecaller_id || '').trim() === employeeId
    );
    const salesLeads = leads.filter((lead) =>
      String(lead.assigned_sales_id || '').trim() === employeeId
    );
    const assignedLeads = role === 'telecaller' ? telecallerLeads
      : (role === 'sales' ? salesLeads : [...new Map(
        [...telecallerLeads, ...salesLeads].map((lead) => [String(lead.id || lead.lead_code), lead])
      ).values()]);
    const assignedLeadIds = new Set(assignedLeads.map((lead) => String(lead.id || '').trim()).filter(Boolean));
    const activeLeads = assignedLeads.filter((lead) =>
      !['won', 'lost'].includes(String(lead.lead_status || '').trim().toLowerCase())
    );
    const wonLeads = periodWonLeads.filter((lead) =>
      String(lead.assigned_sales_id || '').trim() === employeeId ||
      (role === 'telecaller' && String(lead.assigned_telecaller_id || '').trim() === employeeId)
    );
    const visitLeadIds = new Set();
    employeeLogs.filter(isSiteVisitInteraction).forEach((log, index) => {
      visitLeadIds.add(String(log.lead_id || log.id || `log-${index}`));
    });
    assignedLeads.forEach((lead, index) => {
      const visitTimestamp = getIstTimestamp(lead, 'site_visit');
      const hasScheduledStatus = String(lead.lead_status || '').trim().toLowerCase() === 'site visit scheduled';
      const scheduledTimestamp = visitTimestamp ||
        (hasScheduledStatus ? (getIstTimestamp(lead, 'updated') || getIstTimestamp(lead, 'created')) : 0);
      if (scheduledTimestamp && inPeriod(scheduledTimestamp)) {
        visitLeadIds.add(String(lead.id || lead.lead_code || `lead-${index}`));
      }
    });
    const visitsBooked = visitLeadIds.size;
    const completedWonRevenue = wonLeads.reduce((sum, lead) => sum + toNum(lead.deal_value_inr), 0);
    const completedWonKw = wonLeads.reduce((sum, lead) => sum + toNum(lead.system_capacity_kw), 0);
    const assignedPeriodLeads = periodLeads.filter((lead) =>
      String(lead.assigned_telecaller_id || '').trim() === employeeId ||
      String(lead.assigned_sales_id || '').trim() === employeeId
    );
    const employeeHandovers = handovers.filter((task) => {
      const taskType = String(task.task_type || '').toLowerCase();
      const matchesRole = role === 'quotation'
        ? taskType.includes('quot')
        : (role === 'design' && taskType.includes('design'));
      return matchesRole && String(task.assigned_to_emp_id || '').trim() === employeeId;
    });
    const periodEmployeeHandovers = employeeHandovers.filter((task) =>
      inPeriod(getIstTimestamp(task, 'created'))
    );
    const openHandovers = employeeHandovers.filter((task) => !isCompletedHandover(task));
    const completedHandovers = employeeHandovers.filter(isCompletedHandover);
    const turnaroundHours = completedHandovers.map((task) => {
      const createdAt = getIstTimestamp(task, 'created');
      const completedAt = getIstTimestamp(task, 'updated') ||
        getIstTimestamp(task, 'completed');
      return createdAt && completedAt >= createdAt
        ? (completedAt - createdAt) / (60 * 60 * 1000)
        : null;
    }).filter((hours) => hours !== null);
    const avgTurnaroundHours = turnaroundHours.length
      ? Number((turnaroundHours.reduce((sum, hours) => sum + hours, 0) / turnaroundHours.length).toFixed(1))
      : null;
    const leadSurveys = periodSurveys.filter((survey) =>
      assignedLeadIds.has(String(survey.lead_id || '').trim()) ||
      String(survey.sales_emp_id || survey.employee_id || '').trim() === employeeId ||
      (employeeName && String(survey.sales_emp_name || '').trim().toLowerCase() === employeeName)
    );
    const leadHandovers = role === 'sales'
      ? periodHandovers.filter((task) => assignedLeadIds.has(String(task.lead_id || '').trim()))
      : [];
    const loans = assignedLeads.filter((lead) => {
      const status = String(lead.loan_status || '').trim().toLowerCase();
      return status && !['closed', 'rejected', 'cancelled', 'declined'].includes(status);
    }).length;
    const wonCount = wonLeads.length;
    const lostCount = assignedLeads.filter((lead) =>
      String(lead.lead_status || '').trim().toLowerCase() === 'lost' &&
      inPeriod(getIstTimestamp(lead, 'updated') || getIstTimestamp(lead, 'created'))
    ).length;
    const activePipelineKw = activeLeads.reduce((sum, lead) => sum + toNum(lead.system_capacity_kw), 0);
    const overdueLeads = activeLeads.filter((lead) => {
      const followupAt = getIstTimestamp(lead, 'next_followup');
      return followupAt > 0 && followupAt < now;
    }).length;

    return {
      id: employee.id,
      full_name: employee.full_name || '',
      employee_code: employee.employee_code || '',
      assigned_territories: employee.assigned_territories || '',
      role,
      assignedLeads: assignedLeads.length,
      periodLeadsAssigned: assignedPeriodLeads.length,
      activeLeads: activeLeads.length,
      callsLogged: employeeCallLogs.length,
      connectedCalls: employeeCallLogs.filter(isConnectedInteraction).length,
      visitsBooked,
      telecallerConversionPct: assignedLeads.length
        ? Number(((visitsBooked / assignedLeads.length) * 100).toFixed(1))
        : 0,
      surveysCompleted: leadSurveys.length,
      deskRequestsSent: leadHandovers.length,
      dealsWon: wonCount,
      dealsLost: lostCount,
      wonKw: Number(completedWonKw.toFixed(2)),
      wonRevenueInr: completedWonRevenue,
      advanceCollectedInr: wonLeads.reduce((sum, lead) => sum + toNum(lead.advance_amount_inr), 0),
      conversionPct: assignedLeads.length
        ? Number(((wonCount / assignedLeads.length) * 100).toFixed(1))
        : 0,
      activeLoans: loans,
      pipelineKw: Number(activePipelineKw.toFixed(2)),
      overdueLeads,
      totalInteractions: employeeLogs.length,
      tasksReceived: periodEmployeeHandovers.length,
      tasksInProgress: openHandovers.length,
      tasksCompleted: completedHandovers.length,
      avgTurnaroundHours
    };
  });
}

export function computeAnalytics(leads, surveys, handovers, tasks, employees, interactionLogs, granularity, periodOffset) {
  const period = getPeriodWindow(granularity, periodOffset);
  const inPeriod = (timestamp) => period.granularity === 'all' ||
    (timestamp >= period.startMs && timestamp <= period.endMs);
  const previousPeriod = period.granularity === 'all'
    ? null
    : getPeriodWindow(period.granularity, period.offset - 1);
  const inPreviousPeriod = previousPeriod
    ? (timestamp) => isTimestampInWindow(timestamp, previousPeriod)
    : () => false;
  const comparisonLabel = getComparisonLabel(previousPeriod);
  const periodLeads = leads.filter((row) => inPeriod(getIstTimestamp(row, 'created')));
  const previousPeriodLeads = previousPeriod
    ? leads.filter((row) => inPreviousPeriod(getIstTimestamp(row, 'created')))
    : [];
  const periodSurveys = surveys.filter((row) => inPeriod(getIstTimestamp(row, 'created')));
  const periodHandovers = handovers.filter((row) => inPeriod(getIstTimestamp(row, 'created')));
  const periodInteractionLogs = interactionLogs.filter((row) => inPeriod(getIstTimestamp(row, 'created')));
  const periodWonLeads = leads.filter((row) =>
    String(row.lead_status || '').toLowerCase() === 'won' &&
    inPeriod(getIstTimestamp(row, 'updated') || getIstTimestamp(row, 'created'))
  );
  const previousPeriodWonLeads = previousPeriod
    ? leads.filter((row) =>
      String(row.lead_status || '').toLowerCase() === 'won' &&
      inPreviousPeriod(getIstTimestamp(row, 'updated') || getIstTimestamp(row, 'created'))
    )
    : [];
  const isQuotationTask = (task) => String(task.task_type || '').toLowerCase().includes('quot');
  const isDesignTask = (task) => String(task.task_type || '').toLowerCase().includes('design');
  const openHandovers = handovers.filter((task) => !isCompletedHandover(task));
  const periodCompletedHandovers = handovers.filter((task) =>
    isCompletedHandover(task) && inPeriod(getHandoverCompletedTimestamp(task))
  );
  const previousPeriodCompletedHandovers = previousPeriod
    ? handovers.filter((task) =>
      isCompletedHandover(task) && inPreviousPeriod(getHandoverCompletedTimestamp(task))
    )
    : [];
  const byStage = new Map();
  const sourceMetrics = new Map(STANDARD_LEAD_SOURCES.map((source) => [
    source,
    { count: 0, kw: 0, won: 0, wonKw: 0, wonRevenueInr: 0 }
  ]));

  let activePipelineCount = 0;
  let activePipelineKw = 0;

  for (const row of leads) {
    const status = String(row.lead_status || 'New').trim() || 'New';
    const statusLower = status.toLowerCase();
    const kw = toNum(row.system_capacity_kw);

    byStage.set(status, (byStage.get(status) || 0) + 1);

    const isWon = statusLower === 'won';
    const isLost = statusLower === 'lost';

    if (!isWon && !isLost) {
      activePipelineCount += 1;
      activePipelineKw += kw;
    }
  }
  const { statusGroups, total: activeGroupTotal } = buildManagerStatusGroups(leads);
  const quotationsPending = openHandovers.filter(isQuotationTask).length;
  const designsPending = openHandovers.filter(isDesignTask).length;
  const quotationsCompleted = periodCompletedHandovers.filter(isQuotationTask).length;
  const designsCompleted = periodCompletedHandovers.filter(isDesignTask).length;
  const quotationsRequested = periodHandovers.filter(isQuotationTask).length;
  const designsRequested = periodHandovers.filter(isDesignTask).length;
  const deskCompletedCount = quotationsCompleted + designsCompleted;
  const previousDeskCompletedCount = previousPeriodCompletedHandovers
    .filter((task) => isQuotationTask(task) || isDesignTask(task))
    .length;

  for (const row of periodLeads) {
    const source = String(row.lead_source || 'Unknown').trim() || 'Unknown';
    const metrics = sourceMetrics.get(source) || { count: 0, kw: 0, won: 0, wonKw: 0, wonRevenueInr: 0 };
    metrics.count += 1;
    metrics.kw += toNum(row.system_capacity_kw);
    sourceMetrics.set(source, metrics);
  }
  for (const row of periodWonLeads) {
    const source = String(row.lead_source || 'Unknown').trim() || 'Unknown';
    const metrics = sourceMetrics.get(source) || { count: 0, kw: 0, won: 0, wonKw: 0, wonRevenueInr: 0 };
    metrics.won += 1;
    metrics.wonKw += toNum(row.system_capacity_kw);
    metrics.wonRevenueInr += toNum(row.deal_value_inr);
    sourceMetrics.set(source, metrics);
  }

  const periodKw = periodLeads.reduce((sum, row) => sum + toNum(row.system_capacity_kw), 0);
  const wonKw = periodWonLeads.reduce((sum, row) => sum + toNum(row.system_capacity_kw), 0);
  const wonRevenueInr = periodWonLeads.reduce((sum, row) => sum + toNum(row.deal_value_inr), 0);
  const previousWonRevenueInr = previousPeriodWonLeads.reduce((sum, row) => sum + toNum(row.deal_value_inr), 0);
  const siteVisitsScheduled = getSiteVisitCount(leads, interactionLogs, inPeriod);
  const previousSiteVisitsScheduled = previousPeriod
    ? getSiteVisitCount(leads, interactionLogs, inPreviousPeriod)
    : 0;
  const previousPipeline = previousPeriod
    ? getActivePipelineSnapshotAt(leads, interactionLogs, previousPeriod.endMs)
    : null;
  const conversionPct = periodLeads.length
    ? Number(((periodWonLeads.length / periodLeads.length) * 100).toFixed(1))
    : 0;
  const funnelStageOrder = [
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
  ];
  const funnel = [...byStage.entries()].map(([stage, count]) => {
    const stageLeads = leads.filter((row) => String(row.lead_status || 'New').trim() === stage);
    const stageWon = stageLeads.filter((row) => String(row.lead_status || '').toLowerCase() === 'won');
    return {
      stage,
      count,
      kw: stageLeads.reduce((sum, row) => sum + toNum(row.system_capacity_kw), 0),
      wonRevenueInr: stageWon.reduce((sum, row) => sum + toNum(row.deal_value_inr), 0)
    };
  }).sort((a, b) => {
    const normalize = (value) => String(value || '').trim().toLowerCase();
    const aIndex = funnelStageOrder.findIndex((stage) => normalize(stage) === normalize(a.stage));
    const bIndex = funnelStageOrder.findIndex((stage) => normalize(stage) === normalize(b.stage));
    if (aIndex === -1 && bIndex === -1) return normalize(a.stage).localeCompare(normalize(b.stage));
    if (aIndex === -1) return 1;
    if (bIndex === -1) return -1;
    return aIndex - bIndex;
  });
  const sources = [...sourceMetrics.entries()].map(([source, metrics]) => ({
    source,
    ...metrics,
    conversionPct: metrics.count ? Number(((metrics.won / metrics.count) * 100).toFixed(1)) : 0
  })).sort((a, b) => {
    const countDifference = b.count - a.count;
    if (countDifference) return countDifference;
    const aIndex = STANDARD_LEAD_SOURCES.indexOf(a.source);
    const bIndex = STANDARD_LEAD_SOURCES.indexOf(b.source);
    if (aIndex !== -1 || bIndex !== -1) {
      return (aIndex === -1 ? Number.MAX_SAFE_INTEGER : aIndex) -
        (bIndex === -1 ? Number.MAX_SAFE_INTEGER : bIndex);
    }
    return a.source.localeCompare(b.source);
  });
  const recentActivities = buildRecentActivities(leads, interactionLogs, handovers, employees);

  const trends = getTrendBuckets(period).map((bucket) => {
    const bucketLeads = leads.filter((row) => {
      const timestamp = getIstTimestamp(row, 'created');
      return timestamp >= bucket.startMs && timestamp < bucket.endMs;
    });
    const bucketSurveys = surveys.filter((row) => {
      const timestamp = getIstTimestamp(row, 'created');
      return timestamp >= bucket.startMs && timestamp < bucket.endMs;
    });
    const bucketWon = leads.filter((row) => {
      const timestamp = getIstTimestamp(row, 'updated') || getIstTimestamp(row, 'created');
      return String(row.lead_status || '').toLowerCase() === 'won' &&
        timestamp >= bucket.startMs && timestamp < bucket.endMs;
    });
    return {
      label: bucket.label,
      newLeads: bucketLeads.length,
      surveys: bucketSurveys.length,
      won: bucketWon.length
    };
  });
  const bySource = Object.fromEntries([...sourceMetrics.entries()].map(([source, metrics]) => [source, metrics.count]));
  const byStageObject = Object.fromEntries(byStage);
  const nowStamp = nowIST();
  const scorecards = buildEmployeeScorecards(
    leads,
    periodLeads,
    periodWonLeads,
    periodSurveys,
    handovers,
    periodHandovers,
    periodInteractionLogs,
    employees,
    inPeriod
  );
  const bottleneckNow = Date.now();
  const staleCutoff = bottleneckNow - 2 * DAY_MS;
  const activeLeads = leads.filter((lead) =>
    !['won', 'lost'].includes(String(lead.lead_status || '').trim().toLowerCase())
  );
  const overdueFollowUps = activeLeads.filter((lead) => {
    const followupAt = getIstTimestamp(lead, 'next_followup');
    return followupAt > 0 && followupAt < bottleneckNow;
  }).length;
  const unassignedSalesLeads = activeLeads.filter((lead) =>
    ['interested', 'site visit scheduled'].includes(String(lead.lead_status || '').trim().toLowerCase()) &&
    !String(lead.assigned_sales_id || '').trim()
  ).length;
  const stalledNewLeads = leads.filter((lead) =>
    String(lead.lead_status || '').trim().toLowerCase() === 'new' &&
    getIstTimestamp(lead, 'created') > 0 &&
    getIstTimestamp(lead, 'created') < staleCutoff
  ).length;
  const delayedDeskTasks = (taskType) => handovers.filter((task) =>
    String(task.task_type || '').toLowerCase().includes(taskType) &&
    !isCompletedHandover(task) &&
    getIstTimestamp(task, 'created') > 0 &&
    getIstTimestamp(task, 'created') < staleCutoff
  ).length;
  const delayedQuotationTasks = delayedDeskTasks('quot');
  const delayedDesignTasks = delayedDeskTasks('design');
  const bottlenecks = [
    overdueFollowUps > 0 && {
      severity: 'high',
      area: 'Follow-Up Discipline',
      summary: `${overdueFollowUps} active lead(s) have overdue follow-ups requiring immediate owner action.`,
      drilldownKey: 'overdue'
    },
    unassignedSalesLeads > 0 && {
      severity: 'high',
      area: 'Field Sales Allocation',
      summary: `${unassignedSalesLeads} qualified or site-visit lead(s) lack an assigned Field Sales representative.`,
      drilldownKey: 'unassigned_sales'
    },
    stalledNewLeads > 0 && {
      severity: 'medium',
      area: 'Initial Lead Response (>2 Days)',
      summary: `${stalledNewLeads} New lead(s) have awaited first contact for over 2 days.`,
      drilldownKey: 'stalled_new'
    },
    delayedQuotationTasks > 0 && {
      severity: 'medium',
      area: 'Quotation Desk SLA (>2 Days)',
      summary: `${delayedQuotationTasks} Quotation Desk request(s) have been delayed for more than 2 days.`,
      drilldownKey: 'delayed_quotation'
    },
    delayedDesignTasks > 0 && {
      severity: 'medium',
      area: '3D Design Desk SLA (>2 Days)',
      summary: `${delayedDesignTasks} 3D Design Desk request(s) have been delayed for more than 2 days.`,
      drilldownKey: 'delayed_design'
    }
  ].filter(Boolean);

  return {
    period: {
      granularity: period.granularity,
      offset: period.offset,
      label: period.label,
      startIST: period.startIST,
      endIST: period.endIST,
      subLabel: period.subLabel
    },
    kpis: {
      totalLeads: leads.length,
      activePipelineKw: Number(activePipelineKw.toFixed(2)),
      activePipelineCount,
      leadsReceived: periodLeads.length,
      leadsReceivedKw: Number(periodKw.toFixed(2)),
      wonRevenueInr,
      dealsWon: periodWonLeads.length,
      wonKw: Number(wonKw.toFixed(2)),
      conversionPct,
      siteVisitsScheduled,
      surveysCompleted: periodSurveys.length,
      quotationsCompleted,
      quotationsPending,
      designsCompleted,
      designsPending,
      quotationsRequested,
      designsRequested
    },
    deltas: {
      activePipelineKw: buildPercentDelta(activePipelineKw, previousPipeline ? previousPipeline.kw : 0, comparisonLabel),
      leadsReceived: buildPercentDelta(periodLeads.length, previousPeriodLeads.length, comparisonLabel),
      wonRevenueInr: buildCurrencyDelta(wonRevenueInr, previousWonRevenueInr, comparisonLabel),
      siteVisitsSurveys: buildPercentDelta(siteVisitsScheduled, previousSiteVisitsScheduled, comparisonLabel),
      quotationsCompleted: buildPercentDelta(deskCompletedCount, previousDeskCompletedCount, comparisonLabel)
    },
    funnel,
    trends,
    statusGroups,
    sources,
    recentActivities,
    scorecards,
    bottlenecks,
    activeGroupTotal,
    funnelWonRevenueInr: wonRevenueInr,
    generatedAtIST: nowStamp,
    byStage: byStageObject,
    bySource,
    totalLeads: leads.length,
    totalSurveys: surveys.length,
    totalHandovers: handovers.length,
    totalTasks: tasks.length,
    activeEmployeeCount: employees.length
  };
}

export async function getManagerPipelineLeads(forceRefresh = false, sessionToken = '') {
  await requireKypasSession(sessionToken, ['manager']);

  const [rawLeads, rawSurveys, rawHandovers, rawEmployees, rawInteractionLogs] = await Promise.all([
    getTableData('Leads'),
    getTableData('Site_Surveys'),
    getTableData('Task_Handovers'),
    getTableData('Employees'),
    getTableData('Interaction_Logs')
  ]);

  const leadRows = Array.isArray(rawLeads) ? rawLeads : [];
  const surveys = Array.isArray(rawSurveys) ? rawSurveys : [];
  const handovers = Array.isArray(rawHandovers) ? rawHandovers : [];
  const employees = (Array.isArray(rawEmployees) ? rawEmployees : [])
    .filter(isEmployeeActive)
    .map(sanitizeManagerEmployee);
  const interactionLogs = Array.isArray(rawInteractionLogs) ? rawInteractionLogs : [];
  const leads = enrichManagerLeadOwners(leadRows, employees);
  const statuses = getManagerLeadStatuses(leads);
  const roles = [...new Set(employees.map((employee) => String(employee.role || '').trim()).filter(Boolean))];

  return {
    ok: true,
    versionToken: buildVersionToken(leadRows, surveys, handovers, employees, interactionLogs),
    leads,
    surveys,
    handovers,
    employees,
    statuses,
    roles,
    serverClockIST: nowIST(),
    todayIST: todayDateStrIST()
  };
}

export function enrichManagerLeadOwners(leads, employees) {
  const employeesById = new Map(
    (Array.isArray(employees) ? employees : [])
      .filter((employee) => employee && employee.id)
      .map((employee) => [String(employee.id).trim(), employee])
  );

  return (Array.isArray(leads) ? leads : []).map((lead) => {
    const row = lead && typeof lead === 'object' ? lead : {};
    const telecaller = employeesById.get(String(row.assigned_telecaller_id || '').trim());
    const salesEmployee = employeesById.get(String(row.assigned_sales_id || '').trim());

    return {
      ...row,
      telecaller_name: String((telecaller && telecaller.full_name) || row.telecaller_name || '').trim() || 'Unassigned',
      sales_name: String((salesEmployee && salesEmployee.full_name) || row.sales_name || '').trim() || 'Unassigned'
    };
  });
}

export async function managerCreateLead(payload = {}, currentUserId = '', sessionToken = '') {
  await requireKypasSession(sessionToken, ['manager']);

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Lead details are required.');
  }

  const customerName = cleanLeadText(payload.customer_name, 'Customer name', 160);
  if (!customerName) throw new Error('Customer name is required.');

  const mobileNumber = normalizeLeadMobile(payload.mobile_number);
  if (!mobileNumber) throw new Error('Enter a valid 10-digit Indian mobile number.');

  const location = cleanLeadText(payload.location, 'Location', 200);
  const leadSource = cleanLeadText(payload.lead_source || 'Direct', 'Lead source', 120) || 'Direct';
  const monthlyBill = parseOptionalLeadNumber(payload.monthly_electricity_bill, 'Monthly electricity bill');
  const systemCapacityKw = parseOptionalLeadNumber(payload.system_capacity_kw, 'Estimated capacity');
  const assignedTelecallerId = cleanLeadText(payload.assigned_telecaller_id, 'Telecaller assignment', 128);
  const assignedSalesId = cleanLeadText(payload.assigned_sales_id, 'Sales assignment', 128);
  const siteVisitAt = validateSiteVisitAt(payload.site_visit_at);
  const address = cleanLeadText(payload.address, 'Site address', 500);
  const solarRequirements = cleanLeadText(payload.solar_requirements, 'Solar requirements', 2000);

  if (siteVisitAt && !assignedSalesId) {
    throw new Error('Assign a field sales employee before scheduling a site visit.');
  }

  const [leads, disqualifiedLeads, employees] = await Promise.all([
    getTableData('Leads'),
    getTableData('Disqualified_Leads'),
    getTableData('Employees')
  ]);
  const activeEmployees = employees.filter(isEmployeeActive);
  const findAssignee = (id, allowedRoles, label) => {
    if (!id) return null;
    const employee = activeEmployees.find((row) => String(row.id || '').trim() === id);
    if (!employee || !allowedRoles.includes(String(employee.role || '').trim().toLowerCase())) {
      throw new Error(`Selected ${label} is not an active employee with an allowed role.`);
    }
    return employee;
  };
  const telecaller = findAssignee(assignedTelecallerId, ['telecaller', 'manager'], 'telecaller');
  const salesEmployee = findAssignee(assignedSalesId, ['sales', 'manager'], 'field sales employee');

  const duplicate = [...leads, ...disqualifiedLeads].find((lead) =>
    normalizeLeadMobile(lead.mobile_number) === mobileNumber
  );
  if (duplicate) {
    throw new Error(`A lead with this mobile number already exists${duplicate.lead_code ? ` (${duplicate.lead_code})` : ''}.`);
  }

  const id = randomUUID();
  const now = new Date();
  const leadCode = `LD-${todayDateStrIST(now).replace(/-/g, '')}-${id.slice(0, 8).toUpperCase()}`;
  const commonRecord = {
    id,
    lead_code: leadCode,
    customer_name: customerName,
    mobile_number: mobileNumber,
    location,
    lead_source: leadSource,
    monthly_electricity_bill: monthlyBill,
    system_capacity_kw: systemCapacityKw,
    assigned_telecaller_id: telecaller ? telecaller.id : null,
    assigned_sales_id: salesEmployee ? salesEmployee.id : null,
    site_visit_at: siteVisitAt || null,
    address,
    solar_requirements: solarRequirements,
    created_at: now.toISOString()
  };
  const isDisqualified = monthlyBill !== null && monthlyBill < 500;
  const createdLead = isDisqualified
    ? await insertRecord('Disqualified_Leads', {
        ...commonRecord,
        status: 'Disqualified',
        disqualification_reason: 'Monthly electricity bill is below ₹500.',
        notes: solarRequirements
      })
    : await insertRecord('Leads', {
        ...commonRecord,
        lead_status: siteVisitAt ? 'Site Visit Scheduled' : 'New'
      });

  const data = await getManagerPipelineLeads(false, sessionToken);
  return {
    ok: true,
    lead: createdLead,
    message: isDisqualified
      ? 'Lead created and routed to Disqualified Leads.'
      : 'Lead created.',
    data
  };
}

export async function saveManagerEmployee(
  payload = {},
  currentUserId = '',
  sessionToken = '',
  granularity = 'monthly',
  periodOffset = 0,
  governanceLoaded = false
) {
  await requireKypasSession(sessionToken, ['manager']);

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Employee details are required.');
  }

  const employeeId = String(payload.id || '').trim();
  const fullName = cleanLeadText(payload.full_name, 'Employee name', 160);
  const role = String(payload.role || '').trim().toLowerCase();
  const allowedRoles = ['telecaller', 'sales', 'quotation', 'design', 'procurement', 'manager'];
  if (!fullName) throw new Error('Employee name is required.');
  if (!allowedRoles.includes(role)) throw new Error('Select a valid employee role.');

  const employees = await getTableData('Employees');
  const existing = employeeId
    ? employees.find((employee) => String(employee.id || '').trim() === employeeId)
    : null;
  if (employeeId && !existing) throw new Error('Employee not found.');

  let employeeCode = cleanLeadText(payload.employee_code, 'Employee code', 32).toUpperCase();
  const isCodeTaken = (code) => employees.some((employee) =>
    String(employee.employee_code || '').trim().toUpperCase() === code &&
    String(employee.id || '').trim() !== employeeId
  );
  if (!employeeCode) {
    const usedNumbers = employees
      .map((employee) => String(employee.employee_code || '').trim().match(/^EMP-(\d+)$/i))
      .filter(Boolean)
      .map((match) => Number(match[1]));
    let nextNumber = usedNumbers.length ? Math.max(...usedNumbers) + 1 : 1;
    do {
      employeeCode = `EMP-${String(nextNumber++).padStart(3, '0')}`;
    } while (isCodeTaken(employeeCode));
  } else if (isCodeTaken(employeeCode)) {
    throw new Error('That employee code is already in use.');
  }

  const newPin = String(payload.new_pin || '');
  if (newPin && !AUTH_CONFIG.PIN_REGEX.test(newPin)) {
    throw new Error('Login PIN must be 4 to 6 numeric digits.');
  }

  const record = {
    employee_code: employeeCode,
    full_name: fullName,
    role,
    mobile_number: cleanLeadText(payload.mobile_number, 'Mobile number', 32),
    email: cleanLeadText(payload.email, 'Email address', 254),
    assigned_territories: cleanLeadText(payload.assigned_territories, 'Assigned territories', 500),
    is_active: payload.is_active !== false
  };
  const savedEmployeeId = existing ? employeeId : randomUUID();
  if (!existing) record.id = savedEmployeeId;
  if (newPin) {
    const salt = randomBytes(16).toString('hex');
    record.pin_salt = salt;
    record.pin_hash = computePinHash(newPin, salt, savedEmployeeId);
    record.pin_display = newPin;
  }

  if (existing) {
    const updated = await updateRecordById('Employees', employeeId, record);
    if (!updated) throw new Error('Could not update employee.');
  } else {
    await insertRecord('Employees', record);
  }

  const data = await syncManagerPortalData(
    currentUserId,
    granularity,
    periodOffset,
    '',
    governanceLoaded,
    sessionToken
  );
  return {
    ok: true,
    message: existing ? 'Employee updated.' : 'Employee added.',
    data
  };
}

export async function getManagerLeadDetail(leadId, forceRefresh = false, sessionToken = '') {
  await requireKypasSession(sessionToken, ['manager']);

  const cleanLeadId = String(leadId || '').trim();
  if (!cleanLeadId) throw new Error('Lead ID is required.');

  const { data, error } = await supabase
    .from('Interaction_Logs')
    .select('id, lead_id, lead_code, employee_id, employee_name, interaction_type, outcome, new_status, next_followup_at, remarks, created_at')
    .eq('lead_id', cleanLeadId)
    .order('created_at', { ascending: false })
    .limit(20);
  if (error) {
    throw new Error(`[Manager getLeadDetail:${cleanLeadId}] ${error.message}`);
  }

  return {
    ok: true,
    recent_logs: Array.isArray(data) ? data : []
  };
}

export async function getManagerDashboardSnapshot(
  currentUserId = '',
  forceRefresh = false,
  granularity = 'monthly',
  periodOffset = 0,
  sessionToken = ''
) {
  await requireKypasSession(sessionToken, ['manager']);

  const [rawLeads, rawSurveys, rawHandovers, rawTasks, rawEmployees, rawInteractionLogs] = await Promise.all([
    getTableData('Leads'),
    getTableData('Site_Surveys'),
    getTableData('Task_Handovers'),
    getTableData('Assigned_Tasks'),
    getTableData('Employees'),
    getTableData('Interaction_Logs')
  ]);

  const leads = Array.isArray(rawLeads) ? rawLeads : [];
  const surveys = Array.isArray(rawSurveys) ? rawSurveys : [];
  const handovers = Array.isArray(rawHandovers) ? rawHandovers : [];
  const tasks = Array.isArray(rawTasks) ? rawTasks : [];
  const interactionLogs = Array.isArray(rawInteractionLogs) ? rawInteractionLogs : [];
  const employees = (Array.isArray(rawEmployees) ? rawEmployees : [])
    .filter(isEmployeeActive)
    .map(sanitizeManagerEmployee);

  const analytics = computeAnalytics(
    leads,
    surveys,
    handovers,
    tasks,
    employees,
    interactionLogs,
    granularity,
    periodOffset
  );
  const statuses = getManagerLeadStatuses(leads);
  const roles = [...new Set(employees.map((employee) => String(employee.role || '').trim()).filter(Boolean))];
  const serverTime = nowIST();

  return {
    ok: true,
    versionToken: buildVersionToken(leads, surveys, handovers, employees, interactionLogs),
    granularity,
    periodOffset,
    serverTimeIST: serverTime,
    serverReportStampIST: serverTime,
    serverClockIST: serverTime,
    todayIST: todayDateStrIST(),
    activeEmployeeCount: employees.length,
    employees,
    statuses,
    roles,
    analytics
  };
}

export async function getManagerPeriodAnalytics(
  currentUserId = '',
  granularity = 'monthly',
  periodOffset = 0,
  sessionToken = ''
) {
  const snapshot = await getManagerDashboardSnapshot(
    currentUserId,
    false,
    granularity,
    periodOffset,
    sessionToken
  );
  return snapshot;
}

export async function getManagerEmployeeReport(
  employeeId,
  granularity = 'monthly',
  periodOffset = 0,
  sessionToken = ''
) {
  await requireKypasSession(sessionToken, ['manager']);

  const cleanEmployeeId = String(employeeId || '').trim();
  if (!cleanEmployeeId) throw new Error('Employee ID is required.');

  const [leads, surveys, handovers, rawEmployees, rawInteractionLogs] = await Promise.all([
    getTableData('Leads'),
    getTableData('Site_Surveys'),
    getTableData('Task_Handovers'),
    getTableData('Employees'),
    getTableData('Interaction_Logs')
  ]);
  const employees = rawEmployees
    .filter(isEmployeeActive)
    .map(sanitizeEmployee)
    .filter(Boolean);
  const employee = employees.find((row) => String(row.id || '').trim() === cleanEmployeeId);
  if (!employee) throw new Error('Employee not found or inactive.');

  const employeeRole = normalizeEmployeeRole(employee.role);
  const reportEmployee = { ...employee, role: employeeRole };
  const analytics = computeAnalytics(
    leads,
    surveys,
    handovers,
    [],
    employees,
    rawInteractionLogs,
    granularity,
    periodOffset
  );
  const scorecard = analytics.scorecards.find((row) => String(row.id || '').trim() === cleanEmployeeId);
  if (!scorecard) throw new Error('Could not calculate the selected employee report.');

  const period = getPeriodWindow(granularity, periodOffset);
  const isInPeriod = (timestamp) => period.granularity === 'all' ||
    (timestamp >= period.startMs && timestamp <= period.endMs);
  const employeeLeads = leads.filter((lead) => {
    const telecallerMatch = String(lead.assigned_telecaller_id || '').trim() === cleanEmployeeId;
    const salesMatch = String(lead.assigned_sales_id || '').trim() === cleanEmployeeId;
    if (employeeRole === 'telecaller') return telecallerMatch;
    if (employeeRole === 'sales') return salesMatch;
    return telecallerMatch || salesMatch;
  });
  const assignedLeadIds = new Set(employeeLeads.map((lead) => String(lead.id || '').trim()).filter(Boolean));
  const enrichedLeads = enrichManagerLeadOwners(leads, employees);
  const leadsByReference = new Map();
  enrichedLeads.forEach((lead) => {
    if (lead.id) leadsByReference.set(String(lead.id), lead);
    if (lead.lead_code) leadsByReference.set(String(lead.lead_code), lead);
  });
  const findLead = (id, leadCode) =>
    leadsByReference.get(String(id || '')) ||
    leadsByReference.get(String(leadCode || '')) ||
    {};
  const stageBreakdown = buildLeadStageBreakdown(employeeLeads);
  const employeeName = String(employee.full_name || '').trim().toLowerCase();
  const employeeLogs = rawInteractionLogs
    .filter((log) => {
      const logEmployeeId = String(log.employee_id || '').trim();
      const isEmployeeLog = logEmployeeId
        ? logEmployeeId === cleanEmployeeId
        : String(log.employee_name || '').trim().toLowerCase() === employeeName;
      return isEmployeeLog && isInPeriod(getIstTimestamp(log, 'created'));
    })
    .map((log) => {
      const lead = findLead(log.lead_id, log.lead_code);
      return {
        ...log,
        lead_code: log.lead_code || lead.lead_code || '',
        customer_name: lead.customer_name || '',
        mobile_number: lead.mobile_number || '',
        is_connected: isConnectedInteraction(log)
      };
    });
  const uniqueLogs = [...new Map(employeeLogs.map((log, index) => {
    const fallbackKey = [
      log.lead_id || log.lead_code,
      log.interaction_type,
      log.outcome,
      log.created_at,
      log.remarks
    ].join('|');
    return [String(log.id || fallbackKey || `log-${index}`), log];
  })).values()];
  const chronologicalLogs = sortByCreatedAtDesc(uniqueLogs);
  const reportSurveys = surveys
    .filter((survey) => {
      if (!isInPeriod(getIstTimestamp(survey, 'created'))) return false;
      return assignedLeadIds.has(String(survey.lead_id || '').trim()) ||
        String(survey.sales_emp_id || survey.employee_id || '').trim() === cleanEmployeeId ||
        (employeeName && String(survey.sales_emp_name || '').trim().toLowerCase() === employeeName);
    })
    .map((survey) => {
      const lead = findLead(survey.lead_id, survey.lead_code);
      return {
        ...survey,
        lead_code: survey.lead_code || lead.lead_code || '',
        customer_name: survey.customer_name || lead.customer_name || '',
        location: survey.location || lead.location || ''
      };
    });

  const employeesById = new Map(employees.map((row) => [String(row.id || '').trim(), row]));
  const reportTasks = handovers
    .filter((task) => {
      const taskType = String(task.task_type || '').toLowerCase();
      const matchesRole = employeeRole === 'quotation'
        ? taskType.includes('quot')
        : (employeeRole === 'design' && taskType.includes('design'));
      const assignedToId = String(task.assigned_to_emp_id || '').trim();
      return matchesRole && assignedToId === cleanEmployeeId;
    });
  const unassignedDeskTasks = handovers.filter((task) => {
    const taskType = String(task.task_type || '').toLowerCase();
    const matchesRole = employeeRole === 'quotation'
      ? taskType.includes('quot')
      : (employeeRole === 'design' && taskType.includes('design'));
    return matchesRole && !String(task.assigned_to_emp_id || '').trim();
  });
  const formatDeskTask = (task) => {
    const lead = findLead(task.lead_id, task.lead_code);
    const createdMs = getIstTimestamp(task, 'created');
    const completedMs = getIstTimestamp(task, 'updated') || getIstTimestamp(task, 'completed');
    const assignedEmployee = employeesById.get(String(task.assigned_to_emp_id || '').trim());
    return {
      ...task,
      lead_id: task.lead_id || lead.id || '',
      lead_code: task.lead_code || lead.lead_code || '',
      customer_name: task.customer_name || lead.customer_name || '',
      location: task.location || lead.location || '',
      assigned_to_name: task.assigned_to_name || (assignedEmployee && assignedEmployee.full_name) || 'Unassigned',
      created_ms: createdMs,
      turnaround_hours: isCompletedHandover(task) && createdMs && completedMs >= createdMs
        ? Number(((completedMs - createdMs) / (60 * 60 * 1000)).toFixed(1))
        : null
    };
  };
  const reportTaskRows = reportTasks.map(formatDeskTask);
  const unassignedTaskRows = unassignedDeskTasks.map(formatDeskTask);

  return {
    ok: true,
    employee: reportEmployee,
    scorecard,
    period: analytics.period,
    generatedAtIST: nowIST(),
    stageBreakdown,
    callLogs: employeeRole === 'telecaller' ? chronologicalLogs : [],
    surveys: reportSurveys,
    logs: chronologicalLogs,
    tasks: reportTaskRows,
    unassignedTasks: unassignedTaskRows,
    leads: enrichManagerLeadOwners(employeeLeads, employees)
  };
}

export async function getManagerGovernanceData(forceRefresh = false, sessionToken = '') {
  await requireKypasSession(sessionToken, ['manager']);
  const [disqualifiedLeads, archivedLeads] = await Promise.all([
    getTableData('Disqualified_Leads'),
    getTableData('Archived_Leads')
  ]);
  return { ok: true, disqualifiedLeads, archivedLeads };
}

export async function getManagerAssignedTasks(forceRefresh = false, sessionToken = '') {
  await requireKypasSession(sessionToken, ['manager']);
  const assignedTasks = await getTableData('Assigned_Tasks');
  const completedStatuses = new Set(['completed', 'done', 'closed']);
  const openCount = assignedTasks.filter((task) =>
    task.is_completed !== true &&
    !completedStatuses.has(String(task.status || '').trim().toLowerCase())
  ).length;

  return {
    ok: true,
    assignedTasks,
    openCount,
    serverClockIST: nowIST()
  };
}

export async function syncManagerPortalData(
  currentUserId = '',
  granularity = 'monthly',
  periodOffset = 0,
  clientVersionToken = '',
  governanceLoaded = false,
  sessionToken = ''
) {
  await requireKypasSession(sessionToken, ['manager']);
  const [leads, surveys, handovers, tasks, rawEmployees, interactionLogs] = await Promise.all([
    getTableData('Leads'),
    getTableData('Site_Surveys'),
    getTableData('Task_Handovers'),
    getTableData('Assigned_Tasks'),
    getTableData('Employees'),
    getTableData('Interaction_Logs')
  ]);
  const employees = rawEmployees.filter(isEmployeeActive).map(sanitizeManagerEmployee);
  const versionToken = buildVersionToken(leads, surveys, handovers, employees, interactionLogs);
  const serverTime = nowIST();

  if (clientVersionToken && clientVersionToken === versionToken) {
    return {
      ok: true,
      unchanged: true,
      versionToken,
      serverTimeIST: serverTime,
      serverReportStampIST: serverTime,
      serverClockIST: serverTime
    };
  }

  const result = {
    ok: true,
    versionToken,
    leads,
    surveys,
    handovers,
    employees,
    statuses: getManagerLeadStatuses(leads),
    roles: [...new Set(employees.map((employee) => String(employee.role || '').trim()).filter(Boolean))],
    analytics: computeAnalytics(leads, surveys, handovers, tasks, employees, interactionLogs, granularity, periodOffset),
    activeEmployeeCount: employees.length,
    serverTimeIST: serverTime,
    serverReportStampIST: serverTime,
    serverClockIST: serverTime,
    todayIST: todayDateStrIST()
  };

  if (governanceLoaded) {
    const [disqualifiedLeads, archivedLeads] = await Promise.all([
      getTableData('Disqualified_Leads'),
      getTableData('Archived_Leads')
    ]);
    result.governanceLoaded = true;
    result.disqualifiedLeads = disqualifiedLeads;
    result.archivedLeads = archivedLeads;
  }

  return result;
}