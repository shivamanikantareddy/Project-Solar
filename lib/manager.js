import { createHash } from 'node:crypto';
import { requireKypasSession, sanitizeEmployee, isEmployeeActive } from './auth.js';
import { getTableData, nowIST, todayDateStrIST } from './db.js';

function toNum(v) {
  const n = Number(String(v ?? '').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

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

  return { granularity: unit, offset, startMs, endMs, label, startIST, endIST };
}

function buildVersionToken(leads, surveys, handovers, employees) {
  return createHash('sha256')
    .update(JSON.stringify([leads, surveys, handovers, employees]))
    .digest('hex');
}

function computeAnalytics(leads, surveys, handovers, tasks, employees, granularity, periodOffset) {
  const period = getPeriodWindow(granularity, periodOffset);
  const inPeriod = (timestamp) => period.granularity === 'all' ||
    (timestamp >= period.startMs && timestamp <= period.endMs);
  const periodLeads = leads.filter((row) => inPeriod(getIstTimestamp(row, 'created')));
  const periodSurveys = surveys.filter((row) => inPeriod(getIstTimestamp(row, 'created')));
  const periodWonLeads = leads.filter((row) =>
    String(row.lead_status || '').toLowerCase() === 'won' &&
    inPeriod(getIstTimestamp(row, 'updated') || getIstTimestamp(row, 'created'))
  );
  const byStage = new Map();
  const sourceMetrics = new Map();
  const activeStageCounts = new Map();

  let activePipelineCount = 0;
  let activePipelineKw = 0;
  let quotationsPending = 0;
  let designsPending = 0;

  for (const row of leads) {
    const status = String(row.lead_status || 'New').trim() || 'New';
    const statusLower = status.toLowerCase();
    const source = String(row.lead_source || 'Unknown').trim() || 'Unknown';
    const kw = toNum(row.system_capacity_kw);

    byStage.set(status, (byStage.get(status) || 0) + 1);

    const isWon = statusLower === 'won';
    const isLost = statusLower === 'lost';

    if (!isWon && !isLost) {
      activePipelineCount += 1;
      activePipelineKw += kw;
      activeStageCounts.set(status, (activeStageCounts.get(status) || 0) + 1);
    }

    if (statusLower.includes('quote')) {
      quotationsPending += 1;
    }
    if (statusLower.includes('design')) {
      designsPending += 1;
    }
  }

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
  const siteVisitsScheduled = periodLeads.filter((row) =>
    String(row.lead_status || '').toLowerCase() === 'site visit scheduled'
  ).length;
  const conversionPct = periodLeads.length
    ? Number(((periodWonLeads.length / periodLeads.length) * 100).toFixed(1))
    : 0;
  const statusColors = {
    new: '#64748B',
    contacted: '#2563EB',
    interested: '#0EA5E9',
    'follow-up': '#F59E0B',
    'site visit scheduled': '#6366F1',
    'quotation required': '#8B5CF6',
    'design required': '#A855F7',
    'quote / design required': '#7C3AED',
    negotiation: '#1D4ED8'
  };
  const statusGroups = [...activeStageCounts.entries()].map(([label, count]) => ({
    key: label,
    label,
    count,
    pct: activePipelineCount ? Number(((count / activePipelineCount) * 100).toFixed(1)) : 0,
    color: statusColors[label.toLowerCase()] || '#2563EB'
  }));
  const funnel = [...byStage.entries()].map(([stage, count]) => {
    const stageLeads = leads.filter((row) => String(row.lead_status || 'New').trim() === stage);
    const stageWon = stageLeads.filter((row) => String(row.lead_status || '').toLowerCase() === 'won');
    return {
      stage,
      count,
      kw: stageLeads.reduce((sum, row) => sum + toNum(row.system_capacity_kw), 0),
      wonRevenueInr: stageWon.reduce((sum, row) => sum + toNum(row.deal_value_inr), 0)
    };
  });
  const sources = [...sourceMetrics.entries()].map(([source, metrics]) => ({
    source,
    ...metrics,
    conversionPct: metrics.count ? Number(((metrics.won / metrics.count) * 100).toFixed(1)) : 0
  })).sort((a, b) => b.count - a.count);
  const recentActivities = leads
    .map((row) => ({ row, timestamp: getIstTimestamp(row, 'updated') || getIstTimestamp(row, 'created') }))
    .filter((entry) => entry.timestamp > 0)
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, 5)
    .map(({ row, timestamp }) => ({
      kind: 'activity',
      title: String(row.customer_name || row.lead_code || 'Lead update'),
      sub: String(row.lead_status || 'New'),
      timeLabel: new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit',
        month: 'short'
      }).format(new Date(timestamp)),
      lead_id: row.id || ''
    }));

  const endLocal = new Date(period.endMs + IST_OFFSET_MS);
  const endYear = endLocal.getUTCFullYear();
  const endMonth = endLocal.getUTCMonth();
  const trends = [];
  for (let i = 11; i >= 0; i -= 1) {
    const monthStartLocal = Date.UTC(endYear, endMonth - i, 1);
    const nextMonthStartLocal = Date.UTC(endYear, endMonth - i + 1, 1);
    const bucketStart = monthStartLocal - IST_OFFSET_MS;
    const bucketEnd = nextMonthStartLocal - IST_OFFSET_MS;
    const bucketLeads = leads.filter((row) => {
      const timestamp = getIstTimestamp(row, 'created');
      return timestamp >= bucketStart && timestamp < bucketEnd;
    });
    const bucketSurveys = surveys.filter((row) => {
      const timestamp = getIstTimestamp(row, 'created');
      return timestamp >= bucketStart && timestamp < bucketEnd;
    });
    const bucketWon = leads.filter((row) => {
      const timestamp = getIstTimestamp(row, 'updated') || getIstTimestamp(row, 'created');
      return String(row.lead_status || '').toLowerCase() === 'won' &&
        timestamp >= bucketStart && timestamp < bucketEnd;
    });
    trends.push({
      label: new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', month: 'short' })
        .format(new Date(bucketStart)),
      newLeads: bucketLeads.length,
      surveys: bucketSurveys.length,
      won: bucketWon.length
    });
  }
  const bySource = Object.fromEntries([...sourceMetrics.entries()].map(([source, metrics]) => [source, metrics.count]));
  const byStageObject = Object.fromEntries(byStage);
  const nowStamp = nowIST();

  return {
    period: {
      granularity: period.granularity,
      offset: period.offset,
      label: period.label,
      startIST: period.startIST,
      endIST: period.endIST,
      subLabel: 'Previous period'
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
      quotationsCompleted: 0,
      quotationsPending,
      designsCompleted: 0,
      designsPending,
      quotationsRequested: quotationsPending,
      designsRequested: designsPending
    },
    deltas: {
      activePipelineKw: { tone: 'neutral', text: 'Live Supabase snapshot' },
      leadsReceived: { tone: 'neutral', text: `${periodLeads.length} leads in period` },
      wonRevenueInr: { tone: 'neutral', text: `${periodWonLeads.length} won deals` },
      siteVisitsSurveys: { tone: 'neutral', text: `${periodSurveys.length} surveys` },
      quotationsCompleted: { tone: 'neutral', text: `${handovers.length} handovers` }
    },
    funnel,
    trends,
    statusGroups,
    sources,
    recentActivities,
    scorecards: [],
    bottlenecks: [],
    activeGroupTotal: activePipelineCount,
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

  const [rawLeads, rawSurveys, rawHandovers, rawEmployees] = await Promise.all([
    getTableData('Leads'),
    getTableData('Site_Surveys'),
    getTableData('Task_Handovers'),
    getTableData('Employees')
  ]);

  const leads = Array.isArray(rawLeads) ? rawLeads : [];
  const surveys = Array.isArray(rawSurveys) ? rawSurveys : [];
  const handovers = Array.isArray(rawHandovers) ? rawHandovers : [];
  const employees = (Array.isArray(rawEmployees) ? rawEmployees : [])
    .filter(isEmployeeActive)
    .map(sanitizeEmployee);
  const statuses = [...new Set(leads.map((row) => String(row.lead_status || 'New').trim()).filter(Boolean))];
  const roles = [...new Set(employees.map((employee) => String(employee.role || '').trim()).filter(Boolean))];

  return {
    ok: true,
    versionToken: buildVersionToken(leads, surveys, handovers, employees),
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

export async function getManagerDashboardSnapshot(
  currentUserId = '',
  forceRefresh = false,
  granularity = 'monthly',
  periodOffset = 0,
  sessionToken = ''
) {
  await requireKypasSession(sessionToken, ['manager']);

  const [rawLeads, rawSurveys, rawHandovers, rawTasks, rawEmployees] = await Promise.all([
    getTableData('Leads'),
    getTableData('Site_Surveys'),
    getTableData('Task_Handovers'),
    getTableData('Assigned_Tasks'),
    getTableData('Employees')
  ]);

  const leads = Array.isArray(rawLeads) ? rawLeads : [];
  const surveys = Array.isArray(rawSurveys) ? rawSurveys : [];
  const handovers = Array.isArray(rawHandovers) ? rawHandovers : [];
  const tasks = Array.isArray(rawTasks) ? rawTasks : [];
  const employees = (Array.isArray(rawEmployees) ? rawEmployees : [])
    .filter(isEmployeeActive)
    .map(sanitizeEmployee);

  const analytics = computeAnalytics(
    leads,
    surveys,
    handovers,
    tasks,
    employees,
    granularity,
    periodOffset
  );
  const statuses = [...new Set(leads.map((row) => String(row.lead_status || 'New').trim()).filter(Boolean))];
  const roles = [...new Set(employees.map((employee) => String(employee.role || '').trim()).filter(Boolean))];
  const serverTime = nowIST();

  return {
    ok: true,
    versionToken: buildVersionToken(leads, surveys, handovers, employees),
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
  const [leads, surveys, handovers, tasks, rawEmployees] = await Promise.all([
    getTableData('Leads'),
    getTableData('Site_Surveys'),
    getTableData('Task_Handovers'),
    getTableData('Assigned_Tasks'),
    getTableData('Employees')
  ]);
  const employees = rawEmployees.filter(isEmployeeActive).map(sanitizeEmployee);
  const versionToken = buildVersionToken(leads, surveys, handovers, employees);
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
    statuses: [...new Set(leads.map((row) => String(row.lead_status || 'New').trim()).filter(Boolean))],
    roles: [...new Set(employees.map((employee) => String(employee.role || '').trim()).filter(Boolean))],
    analytics: computeAnalytics(leads, surveys, handovers, tasks, employees, granularity, periodOffset),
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