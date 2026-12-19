import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.SUPABASE_URL ||= 'http://127.0.0.1:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key';

const { enrichManagerLeadOwners, getManagerLeadStatuses, sanitizeManagerEmployee } = await import('../lib/manager.js');
const { sortEmployeesByCode } = await import('../lib/db.js');
const { sanitizeEmployee } = await import('../lib/auth.js');

test('enriches pipeline owners from employee IDs and labels unassigned roles', () => {
  const leads = [
    { assigned_telecaller_id: 'tc-1', assigned_sales_id: 'sales-1' },
    { assigned_telecaller_id: '', assigned_sales_id: null }
  ];
  const employees = [
    { id: 'tc-1', full_name: 'Telecaller One' },
    { id: 'sales-1', full_name: 'Sales One' }
  ];

  const enriched = enrichManagerLeadOwners(leads, employees);

  assert.equal(enriched[0].telecaller_name, 'Telecaller One');
  assert.equal(enriched[0].sales_name, 'Sales One');
  assert.equal(enriched[1].telecaller_name, 'Unassigned');
  assert.equal(enriched[1].sales_name, 'Unassigned');
  assert.equal(leads[0].telecaller_name, undefined);
});

test('returns standard pipeline stages in the expected order, including empty stages', () => {
  const statuses = getManagerLeadStatuses([
    { lead_status: 'Lost' },
    { lead_status: 'Custom Review' },
    { lead_status: 'New' }
  ]);

  assert.deepEqual(statuses, [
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
    'Lost',
    'Custom Review'
  ]);
});

test('sorts employees by natural employee-code order without mutating input', () => {
  const employees = [
    { employee_code: 'KYPA16', full_name: 'Employee 16' },
    { employee_code: 'KYPA9', full_name: 'Employee 9' },
    { employee_code: 'KYPA12', full_name: 'Employee 12' },
    { employee_code: 'KYPA8', full_name: 'Employee 8' },
    { employee_code: '', full_name: 'No Code' }
  ];

  assert.deepEqual(
    sortEmployeesByCode(employees).map((employee) => employee.employee_code || employee.full_name),
    ['KYPA8', 'KYPA9', 'KYPA12', 'KYPA16', 'No Code']
  );
  assert.equal(employees[0].employee_code, 'KYPA16');
});

test('exposes stored PIN only in manager employee data', () => {
  const employee = {
    id: 'employee-1',
    pin_display: '4821',
    pin_hash: 'secret-hash',
    pin_salt: 'secret-salt'
  };

  assert.equal(sanitizeManagerEmployee(employee).pin_display, '4821');
  assert.equal('pin_hash' in sanitizeManagerEmployee(employee), false);
  assert.equal('pin_salt' in sanitizeManagerEmployee(employee), false);
  assert.equal('pin_display' in sanitizeEmployee(employee), false);
});
