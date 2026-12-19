import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.SUPABASE_URL ||= 'http://127.0.0.1:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key';

const { buildLeadStageBreakdown, computeAnalytics, sortByCreatedAtDesc } = await import('../lib/manager.js');

test('computes telecaller, field sales, and engineering desk scorecards', () => {
  const createdAt = new Date().toISOString();
  const completedAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  const leads = [
    {
      id: 'lead-won',
      assigned_telecaller_id: 'tc-1',
      assigned_sales_id: 'sales-1',
      lead_status: 'Won',
      system_capacity_kw: 5,
      deal_value_inr: 100000,
      advance_amount_inr: 5000,
      site_visit_at: createdAt,
      created_at: createdAt,
      updated_at: createdAt
    },
    {
      id: 'lead-visit',
      assigned_telecaller_id: 'tc-1',
      assigned_sales_id: 'sales-1',
      lead_status: 'Site Visit Scheduled',
      system_capacity_kw: 3,
      site_visit_at: createdAt,
      created_at: createdAt,
      updated_at: createdAt
    }
  ];
  const surveys = [{ lead_id: 'lead-won', sales_emp_id: 'sales-1', created_at: createdAt }];
  const handovers = [
    {
      lead_id: 'lead-won',
      assigned_to_emp_id: 'quote-1',
      task_type: 'Quotation',
      status: 'Approved',
      created_at: createdAt,
      updated_at: completedAt
    },
    {
      task_type: '3D Design',
      assigned_to_emp_id: 'design-1',
      status: 'In Progress',
      created_at: createdAt
    },
    {
      task_type: 'Quotation',
      status: 'In Progress',
      created_at: createdAt
    }
  ];
  const interactionLogs = [
    {
      employee_id: 'tc-1',
      lead_id: 'lead-won',
      outcome: 'Connected - Interested',
      new_status: 'Interested',
      created_at: createdAt
    },
    {
      employee_id: 'tc-1',
      lead_id: 'lead-visit',
      outcome: 'Site Visit Scheduled',
      new_status: 'Site Visit Scheduled',
      created_at: createdAt
    }
  ];
  const employees = [
    { id: 'tc-1', full_name: 'Telecaller One', role: 'telecaller' },
    { id: 'sales-1', full_name: 'Sales One', role: 'Field Sales' },
    { id: 'quote-1', full_name: 'Quotation One', role: 'quotation' },
    { id: 'design-1', full_name: 'Design One', role: 'design' }
  ];

  const result = computeAnalytics(
    leads,
    surveys,
    handovers,
    [],
    employees,
    interactionLogs,
    'all',
    0
  );
  const telecaller = result.scorecards.find((scorecard) => scorecard.role === 'telecaller');
  const sales = result.scorecards.find((scorecard) => scorecard.role === 'sales');
  const quotation = result.scorecards.find((scorecard) => scorecard.role === 'quotation');
  const design = result.scorecards.find((scorecard) => scorecard.role === 'design');

  assert.equal(telecaller.assignedLeads, 2);
  assert.equal(telecaller.callsLogged, 2);
  assert.equal(telecaller.connectedCalls, 2);
  assert.equal(telecaller.visitsBooked, 2);
  assert.equal(sales.surveysCompleted, 1);
  assert.equal(sales.deskRequestsSent, 1);
  assert.equal(sales.dealsWon, 1);
  assert.equal(sales.wonKw, 5);
  assert.equal(sales.wonRevenueInr, 100000);
  assert.equal(sales.advanceCollectedInr, 5000);
  assert.equal(quotation.tasksReceived, 1);
  assert.equal(quotation.tasksCompleted, 1);
  assert.equal(quotation.avgTurnaroundHours, 2);
  assert.equal(quotation.tasksInProgress, 0);
  assert.equal(design.tasksReceived, 1);
  assert.equal(design.tasksInProgress, 1);
});

test('includes standard lead sources even when they have no leads', () => {
  const createdAt = new Date().toISOString();
  const result = computeAnalytics(
    [
      { lead_source: 'Facebook', lead_status: 'New', system_capacity_kw: 2, created_at: createdAt },
      { lead_source: 'Facebook', lead_status: 'New', system_capacity_kw: 3, created_at: createdAt },
      { lead_source: 'Direct', lead_status: 'New', system_capacity_kw: 1, created_at: createdAt }
    ],
    [],
    [],
    [],
    [],
    [],
    'all',
    0
  );

  assert.deepEqual(result.sources.slice(0, 2).map((source) => source.source), ['Facebook', 'Direct']);
  assert.equal(result.sources.length, 8);
  assert.equal(result.sources.find((source) => source.source === 'Bulk Import').count, 0);
  assert.equal(result.sources.find((source) => source.source === 'Customer Referral').count, 0);
});

test('telecaller transfers do not inflate call KPIs', () => {
  const createdAt = new Date().toISOString();
  const result = computeAnalytics(
    [{
      id: 'lead-1',
      assigned_telecaller_id: 'tc-1',
      lead_status: 'Interested',
      created_at: createdAt
    }],
    [],
    [],
    [],
    [{ id: 'tc-1', full_name: 'Telecaller One', role: 'telecaller' }],
    [
      {
        employee_id: 'tc-1',
        interaction_type: 'Call',
        outcome: 'Connected - Interested',
        new_status: 'Interested',
        created_at: createdAt
      },
      {
        employee_id: 'tc-1',
        interaction_type: 'Transfer',
        outcome: 'Transferred to another telecaller',
        new_status: '',
        created_at: createdAt
      }
    ],
    'all',
    0
  );

  const telecaller = result.scorecards.find((scorecard) => scorecard.role === 'telecaller');
  assert.equal(telecaller.callsLogged, 1);
  assert.equal(telecaller.connectedCalls, 1);
});

test('groups dashboard leads into the four work queues and includes won in the total', () => {
  const statuses = [
    ...Array(4).fill('New'),
    'Contacted',
    ...Array(2).fill('Follow-up'),
    ...Array(2).fill('Interested'),
    ...Array(3).fill('Site Visit Scheduled'),
    'Quotation Required',
    'Design Required',
    ...Array(2).fill('Quote / Design Required'),
    'Negotiation',
    ...Array(2).fill('Won'),
    ...Array(3).fill('Lost')
  ];
  const result = computeAnalytics(
    statuses.map((lead_status) => ({ lead_status })),
    [],
    [],
    [],
    [],
    [],
    'all',
    0
  );

  assert.deepEqual(result.statusGroups.map(({ key, label, count }) => ({ key, label, count })), [
    { key: 'telecalling', label: 'Telecalling Queue', count: 7 },
    { key: 'field_visits', label: 'Site Visits & Surveys', count: 5 },
    { key: 'desks', label: 'Quote & 3D Desks', count: 4 },
    { key: 'closing', label: 'Negotiation & Won', count: 3 }
  ]);
  assert.deepEqual(result.statusGroups.map((group) => group.pct), [36.8, 26.3, 21.1, 15.8]);
  assert.equal(result.activeGroupTotal, 19);
  assert.equal(result.kpis.activePipelineCount, 17);
});

test('reports current follow-up, allocation, and desk-delay bottlenecks', () => {
  const now = Date.now();
  const oldCreatedAt = new Date(now - 3 * 24 * 60 * 60 * 1000).toISOString();
  const overdueAt = new Date(now - 24 * 60 * 60 * 1000).toISOString();
  const recentCreatedAt = new Date(now - 60 * 60 * 1000).toISOString();
  const result = computeAnalytics(
    [
      {
        lead_status: 'Interested',
        assigned_sales_id: '',
        next_followup_at: overdueAt,
        created_at: oldCreatedAt
      },
      { lead_status: 'New', created_at: oldCreatedAt },
      { lead_status: 'New', created_at: recentCreatedAt },
      { lead_status: 'Won', next_followup_at: overdueAt, created_at: oldCreatedAt }
    ],
    [],
    [
      { task_type: 'Quotation', status: 'In Progress', created_at: oldCreatedAt },
      { task_type: '3D Design', status: 'In Progress', created_at: oldCreatedAt },
      { task_type: 'Quotation', status: 'Approved', created_at: oldCreatedAt }
    ],
    [],
    [],
    [],
    'all',
    0
  );

  assert.deepEqual(
    result.bottlenecks.map((bottleneck) => bottleneck.drilldownKey),
    ['overdue', 'unassigned_sales', 'stalled_new', 'delayed_quotation', 'delayed_design']
  );
  assert.deepEqual(
    result.bottlenecks.map((bottleneck) => bottleneck.severity),
    ['high', 'high', 'medium', 'medium', 'medium']
  );
});

test('builds the recent activity feed from overdue leads, desk tasks, and call logs', () => {
  const now = Date.now();
  const overdueAshok = new Date(now - 200 * 24 * 60 * 60 * 1000).toISOString();
  const overdueKishore = new Date(now - 100 * 24 * 60 * 60 * 1000).toISOString();
  const taskUpdatedAt = new Date(now - 4 * 24 * 60 * 60 * 1000).toISOString();
  const callCreatedAt = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
  const result = computeAnalytics(
    [
      {
        id: 'ashok',
        customer_name: 'Ashok',
        lead_status: 'Interested',
        system_capacity_kw: 0,
        assigned_sales_id: 'sales-1',
        next_followup_at: overdueAshok
      },
      {
        id: 'kishore',
        customer_name: 'Kishore',
        lead_status: 'New',
        assigned_sales_id: 'sales-1',
        next_followup_at: overdueKishore
      },
      {
        id: 'design-lead',
        customer_name: 'Tipatirthy Vimal',
        lead_status: 'Design Required',
        system_capacity_kw: 5
      },
      { id: 'call-lead', customer_name: 'Lead Call', lead_status: 'Contacted' }
    ],
    [],
    [{
      lead_id: 'design-lead',
      assigned_to_emp_id: 'design-1',
      task_type: '3D Design',
      status: 'In Progress',
      updated_at: taskUpdatedAt
    }],
    [],
    [
      { id: 'sales-1', full_name: 'Hema', role: 'sales' },
      { id: 'design-1', full_name: 'Pranay', role: 'design' },
      { id: 'tc-1', full_name: 'Varalakshmi', role: 'telecaller' }
    ],
    [{
      lead_id: 'call-lead',
      employee_id: 'tc-1',
      interaction_type: 'Call',
      outcome: 'Not reachable',
      created_at: callCreatedAt
    }],
    'all',
    0
  );
  const activities = result.recentActivities;

  assert.deepEqual(activities.map((activity) => activity.title), [
    'Overdue follow-up: Ashok',
    'Overdue follow-up: Kishore',
    'Design Deliverable — Tipatirthy Vimal',
    'Phone Call — Lead Call'
  ]);
  assert.equal(activities[0].sub, '0 kW • Owner: Hema');
  assert.equal(activities[2].sub, '5 kW • Pranay: 3D Design status: In Progress');
  assert.equal(activities[3].sub, 'Varalakshmi: Not reachable');
  assert.match(activities[0].timeLabel, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.match(activities[2].timeLabel, /^\d{2}-\d{2} \d{2}:\d{2}$/);
});

test('orders employee call logs newest first', () => {
  const rows = [
    { id: 'old', created_at: '2026-12-10T09:00:00Z' },
    { id: 'newest', created_at: '2026-12-12T09:00:00Z' },
    { id: 'middle', created_at: '2026-12-11T09:00:00Z' }
  ];

  assert.deepEqual(sortByCreatedAtDesc(rows).map((row) => row.id), ['newest', 'middle', 'old']);
  assert.equal(rows[0].id, 'old');
});

test('keeps individual lead stages in the displayed order and includes won/lost', () => {
  const result = buildLeadStageBreakdown([
    { lead_status: 'Lost', system_capacity_kw: 2 },
    { lead_status: 'Design Required', system_capacity_kw: 2 },
    { lead_status: 'New', system_capacity_kw: 1 },
    { lead_status: 'Quotation Required', system_capacity_kw: 3 },
    { lead_status: 'Won', system_capacity_kw: 5 },
    { lead_status: 'Follow-up', system_capacity_kw: 4 },
    { lead_status: 'Quote / Design Required', system_capacity_kw: 1 },
    { lead_status: 'Site Visit Scheduled', system_capacity_kw: 6 },
    { lead_status: 'Contacted', system_capacity_kw: 7 },
    { lead_status: 'Interested', system_capacity_kw: 8 },
    { lead_status: 'Negotiation', system_capacity_kw: 9 }
  ]);

  assert.deepEqual(result.map((stage) => stage.stage), [
    'New',
    'Contacted',
    'Follow-up',
    'Interested',
    'Site Visit Scheduled',
    'Quote / Design Required',
    'Negotiation',
    'Won',
    'Lost'
  ]);
  assert.deepEqual(result[5], { stage: 'Quote / Design Required', count: 3, kw: 6 });
});

test('labels the prior monthly comparison period by month and year', () => {
  const result = computeAnalytics([], [], [], [], [], [], 'monthly', 0);
  const istNow = new Date(Date.now() + (330 * 60 * 1000));
  const previousMonthStart = Date.UTC(
    istNow.getUTCFullYear(),
    istNow.getUTCMonth() - 1,
    1
  ) - (330 * 60 * 1000);
  const expectedLabel = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    month: 'long',
    year: 'numeric'
  }).format(new Date(previousMonthStart));

  assert.equal(result.period.subLabel, expectedLabel);
  assert.notEqual(result.period.subLabel, 'Previous period');
});

test('plots monthly pipeline velocity by day within the selected month', () => {
  const istNow = new Date(Date.now() + (330 * 60 * 1000));
  const year = istNow.getUTCFullYear();
  const month = istNow.getUTCMonth();
  const monthStart = Date.UTC(year, month, 1) - (330 * 60 * 1000);
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const atDay = (day, hour = 12) => new Date(
    monthStart + (day - 1) * 24 * 60 * 60 * 1000 + hour * 60 * 60 * 1000
  ).toISOString();
  const monthLabel = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    month: 'short'
  }).format(new Date(monthStart));
  const result = computeAnalytics(
    [
      { lead_status: 'New', created_at: atDay(1) },
      { lead_status: 'New', created_at: atDay(daysInMonth) },
      {
        lead_status: 'Won',
        created_at: new Date(monthStart - 24 * 60 * 60 * 1000).toISOString(),
        updated_at: atDay(daysInMonth)
      }
    ],
    [{ created_at: atDay(2) }],
    [],
    [],
    [],
    [],
    'monthly',
    0
  );

  assert.equal(result.trends.length, daysInMonth);
  assert.equal(result.trends[0].label, `01 ${monthLabel}`);
  assert.equal(result.trends[0].newLeads, 1);
  assert.equal(result.trends[1].surveys, 1);
  assert.equal(result.trends[daysInMonth - 1].label, `${daysInMonth} ${monthLabel}`);
  assert.equal(result.trends[daysInMonth - 1].newLeads, 1);
  assert.equal(result.trends[daysInMonth - 1].won, 1);
});

test('compares dashboard KPIs with the prior period and counts desk handovers', () => {
  const istNow = new Date(Date.now() + (330 * 60 * 1000));
  const currentStart = Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), 1) - (330 * 60 * 1000);
  const previousStart = Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth() - 1, 1) - (330 * 60 * 1000);
  const currentDate = (offset = 0) => new Date(currentStart + offset).toISOString();
  const previousDate = (offset = 0) => new Date(previousStart + offset).toISOString();
  const previousLabel = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    month: 'short',
    year: 'numeric'
  }).format(new Date(previousStart));
  const leads = [
    {
      id: 'old-pipeline',
      lead_status: 'New',
      system_capacity_kw: 185,
      site_visit_at: previousDate(3 * 60 * 60 * 1000),
      created_at: previousDate(60 * 60 * 1000),
      updated_at: previousDate(60 * 60 * 1000)
    },
    {
      id: 'previous-won',
      lead_status: 'Won',
      system_capacity_kw: 0,
      deal_value_inr: 2675000,
      site_visit_at: previousDate(4 * 60 * 60 * 1000),
      created_at: previousDate(2 * 60 * 60 * 1000),
      updated_at: previousDate(2 * 60 * 60 * 1000)
    },
    ...['previous-lost-1', 'previous-lost-2'].map((id, index) => ({
      id,
      lead_status: 'Lost',
      system_capacity_kw: 0,
      site_visit_at: previousDate((5 + index) * 60 * 60 * 1000),
      created_at: previousDate((3 + index) * 60 * 60 * 1000),
      updated_at: previousDate((3 + index) * 60 * 60 * 1000)
    })),
    {
      id: 'current-pipeline',
      lead_code: 'LD-current-pipeline',
      lead_status: 'New',
      system_capacity_kw: 769,
      site_visit_at: currentDate(3 * 60 * 60 * 1000),
      created_at: currentDate(60 * 60 * 1000),
      updated_at: currentDate(60 * 60 * 1000)
    },
    {
      id: 'current-won',
      lead_status: 'Won',
      deal_value_inr: 600000,
      created_at: currentDate(2 * 60 * 60 * 1000),
      updated_at: currentDate(2 * 60 * 60 * 1000)
    }
  ];
  const handovers = [
    {
      task_type: 'Quotation',
      status: 'Approved',
      created_at: previousDate(60 * 60 * 1000),
      updated_at: previousDate(2 * 60 * 60 * 1000)
    },
    ...Array.from({ length: 8 }, (_, index) => ({
      task_type: 'Quotation',
      status: 'Approved',
      created_at: currentDate((index + 1) * 60 * 60 * 1000),
      updated_at: currentDate((index + 1) * 60 * 60 * 1000)
    })),
    ...Array.from({ length: 4 }, (_, index) => ({
      task_type: '3D Design',
      status: 'Approved',
      created_at: currentDate((index + 10) * 60 * 60 * 1000),
      updated_at: currentDate((index + 10) * 60 * 60 * 1000)
    })),
    ...Array.from({ length: 8 }, () => ({
      task_type: 'Quotation',
      status: 'In Progress',
      created_at: previousDate(60 * 60 * 1000)
    })),
    ...Array.from({ length: 11 }, () => ({
      task_type: '3D Design',
      status: 'In Progress',
      created_at: previousDate(60 * 60 * 1000)
    }))
  ];
  const result = computeAnalytics(
    leads,
    Array.from({ length: 12 }, (_, index) => ({ created_at: currentDate((index + 1) * 60 * 60 * 1000) })),
    handovers,
    [],
    [],
    [{
      lead_code: 'LD-current-pipeline',
      outcome: 'Site Visit Scheduled',
      created_at: currentDate(4 * 60 * 60 * 1000)
    }],
    'monthly',
    0
  );

  assert.equal(result.kpis.leadsReceived, 2);
  assert.equal(result.kpis.activePipelineKw, 954);
  assert.equal(result.kpis.wonRevenueInr, 600000);
  assert.equal(result.kpis.siteVisitsScheduled, 1);
  assert.equal(result.kpis.surveysCompleted, 12);
  assert.equal(result.kpis.quotationsCompleted, 8);
  assert.equal(result.kpis.designsCompleted, 4);
  assert.equal(result.kpis.quotationsPending, 8);
  assert.equal(result.kpis.designsPending, 11);
  assert.equal(result.deltas.leadsReceived.text, `↓ 50.0% vs ${previousLabel}`);
  assert.equal(result.deltas.wonRevenueInr.text, `↓ -₹20.75 L vs ${previousLabel}`);
  assert.equal(result.deltas.siteVisitsSurveys.text, `↓ 75.0% vs ${previousLabel}`);
  assert.equal(result.deltas.quotationsCompleted.text, `↑ 1100.0% vs ${previousLabel}`);
});

test('keeps desk tasks received period-based and completed/SLA all-time', () => {
  const now = Date.now();
  const oldCreatedAt = new Date(now - 45 * 24 * 60 * 60 * 1000).toISOString();
  const oldCompletedAt = new Date(now - 45 * 24 * 60 * 60 * 1000 + 2 * 60 * 60 * 1000).toISOString();
  const currentCreatedAt = new Date(now - 2 * 60 * 60 * 1000).toISOString();
  const currentCompletedAt = new Date(now - 60 * 60 * 1000).toISOString();
  const result = computeAnalytics(
    [],
    [],
    [
      {
        task_type: 'Quotation',
        assigned_to_emp_id: 'quote-1',
        status: 'Approved',
        created_at: oldCreatedAt,
        updated_at: oldCompletedAt
      },
      {
        task_type: 'Quotation',
        assigned_to_emp_id: 'quote-1',
        status: 'Approved',
        created_at: currentCreatedAt,
        updated_at: currentCompletedAt
      },
      {
        task_type: 'Quotation',
        assigned_to_emp_id: 'quote-1',
        status: 'In Progress',
        created_at: oldCreatedAt
      }
    ],
    [],
    [{ id: 'quote-1', full_name: 'Quotation One', role: 'quotation' }],
    [],
    'monthly',
    0
  );
  const quotation = result.scorecards.find((scorecard) => scorecard.role === 'quotation');

  assert.equal(quotation.tasksReceived, 1);
  assert.equal(quotation.tasksInProgress, 1);
  assert.equal(quotation.tasksCompleted, 2);
  assert.equal(quotation.avgTurnaroundHours, 1.5);
});
