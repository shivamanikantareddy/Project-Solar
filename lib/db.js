import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://enkifsxqorbwnwanmfop.supabase.co';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

if (!SUPABASE_SERVICE_ROLE_KEY) {
  console.warn('[KYPAS DB] Missing SUPABASE_SERVICE_ROLE_KEY environment variable.');
}

export const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false }
});

const TABLE_NAME_CACHE = new Map();
const TABLE_PAGE_SIZE = 1000;
const EMPLOYEE_CODE_COLLATOR = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

function candidateTableNames(logicalName) {
  const clean = String(logicalName || '').trim();
  if (!clean) return [];
  const lower = clean.toLowerCase();
  const snake = clean
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/\s+/g, '_')
    .toLowerCase();
  return [...new Set([clean, lower, snake])];
}

export async function resolveTableName(logicalName) {
  const key = String(logicalName || '').trim();
  if (TABLE_NAME_CACHE.has(key)) {
    return TABLE_NAME_CACHE.get(key);
  }

  for (const candidate of candidateTableNames(key)) {
    const { error } = await supabase.from(candidate).select('*', { head: true, count: 'exact' }).limit(1);
    if (!error) {
      TABLE_NAME_CACHE.set(key, candidate);
      return candidate;
    }
  }

  TABLE_NAME_CACHE.set(key, key);
  return key;
}

export async function getTableData(tableName) {
  const resolved = await resolveTableName(tableName);
  const rows = [];

  for (let offset = 0; ; offset += TABLE_PAGE_SIZE) {
    const { data, error } = await supabase
      .from(resolved)
      .select('*')
      .order('id', { ascending: true })
      .range(offset, offset + TABLE_PAGE_SIZE - 1);
    if (error) {
      throw new Error(`[DB getTableData:${resolved}] ${error.message}`);
    }

    const page = Array.isArray(data) ? data : [];
    rows.push(...page);
    if (page.length < TABLE_PAGE_SIZE) break;
  }

  return resolved.toLowerCase() === 'employees' ? sortEmployeesByCode(rows) : rows;
}

export function sortEmployeesByCode(employees) {
  const rows = Array.isArray(employees) ? employees : [];
  return [...rows].sort((a, b) => {
    const codeA = String(a.employee_code || '').trim();
    const codeB = String(b.employee_code || '').trim();
    if (!codeA && codeB) return 1;
    if (codeA && !codeB) return -1;
    const codeOrder = EMPLOYEE_CODE_COLLATOR.compare(codeA, codeB);
    if (codeOrder) return codeOrder;
    const nameOrder = String(a.full_name || '').localeCompare(String(b.full_name || ''));
    if (nameOrder) return nameOrder;
    return String(a.id || '').localeCompare(String(b.id || ''));
  });
}

export async function insertRecord(tableName, record) {
  const resolved = await resolveTableName(tableName);
  const { data, error } = await supabase.from(resolved).insert(record).select().single();
  if (error) {
    throw new Error(`[DB insertRecord:${resolved}] ${error.message}`);
  }
  return data;
}

export async function updateRecordById(tableName, id, patch) {
  const resolved = await resolveTableName(tableName);
  const { data, error } = await supabase
    .from(resolved)
    .update(patch)
    .eq('id', id)
    .select()
    .maybeSingle();
  if (error) {
    throw new Error(`[DB updateRecordById:${resolved}] ${error.message}`);
  }
  return data;
}

export async function deleteRecordById(tableName, id) {
  const resolved = await resolveTableName(tableName);
  const { error } = await supabase.from(resolved).delete().eq('id', id);
  if (error) {
    throw new Error(`[DB deleteRecordById:${resolved}] ${error.message}`);
  }
  return true;
}

export function nowIST(date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });
  const parts = Object.fromEntries(
    formatter.formatToParts(date).filter((p) => p.type !== 'literal').map((p) => [p.type, p.value])
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

export function todayDateStrIST(date = new Date()) {
  return nowIST(date).slice(0, 10);
}