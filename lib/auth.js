import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { supabase, getTableData, updateRecordById, nowIST, todayDateStrIST } from './db.js';

export const AUTH_CONFIG = {
  SESSION_TTL_MS: 12 * 60 * 60 * 1000,
  MAX_SESSIONS_PER_EMP: 4,
  MAX_FAILED_ATTEMPTS: 5,
  LOCKOUT_MS: 15 * 60 * 1000,
  PIN_REGEX: /^\d{4,6}$/
};

export function normCode(val) {
  return String(val ?? '').trim().toUpperCase();
}

export function normMobileLast10(val) {
  const digits = String(val ?? '').replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

export function computePinHash(pin, salt, empId) {
  const raw = `${salt || ''}:${pin || ''}:${empId || ''}`;
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function constantTimeEquals(a, b) {
  const s1 = Buffer.from(String(a || ''), 'utf8');
  const s2 = Buffer.from(String(b || ''), 'utf8');
  if (s1.length === 0 || s1.length !== s2.length) return false;
  return crypto.timingSafeEqual(s1, s2);
}

export function isEmployeeActive(emp) {
  if (!emp) return false;
  const v = String(emp.is_active ?? 'TRUE').trim().toUpperCase();
  return v !== 'FALSE' && v !== '0' && v !== 'NO';
}

export function sanitizeEmployee(emp) {
  if (!emp || typeof emp !== 'object') return null;
  const copy = {};
  for (const [k, v] of Object.entries(emp)) {
    if (k !== 'pin_hash' && k !== 'pin_salt' && k !== 'pin_display') {
      copy[k] = v;
    }
  }
  copy.has_pin = Boolean(String(emp.pin_hash || '').trim());
  return copy;
}

export async function findEmployeeByCodeOrId(codeOrId) {
  const target = normCode(codeOrId);
  if (!target) return null;
  const rows = await getTableData('Employees');
  return rows.find(
    (r) => normCode(r.employee_code) === target || normCode(r.id) === target
  ) || null;
}

export async function createSessionForEmployee(emp) {
  const token = crypto.randomUUID().replace(/-/g, '') + '_' + Math.floor(100000 + Math.random() * 900000);
  const nowMs = Date.now();
  const expiresAtMs = nowMs + AUTH_CONFIG.SESSION_TTL_MS;
  const empId = String(emp.id).trim();

  await supabase.from('auth_sessions').delete().lt('expires_at_ms', nowMs);
  const { data: existing } = await supabase
    .from('auth_sessions')
    .select('token, created_at_ms')
    .eq('emp_id', empId)
    .order('created_at_ms', { ascending: true });

  if (existing && existing.length >= AUTH_CONFIG.MAX_SESSIONS_PER_EMP) {
    const dropCount = existing.length - AUTH_CONFIG.MAX_SESSIONS_PER_EMP + 1;
    const toDrop = existing.slice(0, dropCount).map((x) => x.token);
    await supabase.from('auth_sessions').delete().in('token', toDrop);
  }

  const record = {
    token,
    emp_id: empId,
    emp_code: normCode(emp.employee_code),
    role: String(emp.role || '').trim().toLowerCase(),
    created_at_ms: nowMs,
    expires_at_ms: expiresAtMs
  };

  const { error } = await supabase.from('auth_sessions').insert(record);
  if (error) throw new Error(`Session insert failed: ${error.message}`);
  return { token, record };
}

export async function getSessionRecord(token) {
  const clean = String(token || '').trim();
  if (!clean) return null;
  const { data } = await supabase.from('auth_sessions').select('*').eq('token', clean).maybeSingle();
  if (!data) return null;
  if (Number(data.expires_at_ms || 0) <= Date.now()) {
    await supabase.from('auth_sessions').delete().eq('token', clean);
    return null;
  }
  return data;
}

export async function requireKypasSession(sessionToken, allowedRoles = []) {
  const rec = await getSessionRecord(sessionToken);
  if (!rec) {
    throw new Error('[AUTH_EXPIRED] Your 12-hour session has expired. Please sign in again.');
  }
  const emp = await findEmployeeByCodeOrId(rec.emp_id);
  if (!emp || !isEmployeeActive(emp)) {
    throw new Error('[AUTH_EXPIRED] Account inactive or not found.');
  }
  const role = String(emp.role || '').trim().toLowerCase();
  if (Array.isArray(allowedRoles) && allowedRoles.length > 0 && !allowedRoles.includes(role)) {
    throw new Error(`Access denied: Role "${role}" is not permitted for this action.`);
  }
  return sanitizeEmployee(emp);
}

export function renderHtmlView(templateName, replacements = {}) {
  const viewsDir = path.resolve(process.cwd(), 'views');
  const filePath = path.join(viewsDir, `${templateName}.html`);
  let html = fs.readFileSync(filePath, 'utf8');

  // Expand <?!= include('PartialName'); ?>
  html = html.replace(/<\?!=\s*include\(['"]([^'"]+)['"]\)\s*;?\s*\?>/g, (_match, partName) => {
    const partPath = path.join(viewsDir, `${partName}.html`);
    if (!fs.existsSync(partPath)) {
      throw new Error(`View include not found: ${partName}`);
    }
    return fs.readFileSync(partPath, 'utf8');
  });

  // Inject both escaped (<?= KEY ?>) and unescaped (<?!= KEY ?>) placeholders.
  for (const [key, val] of Object.entries(replacements)) {
    const safeJson = JSON.stringify(val).replace(/</g, '\\u003c');
    html = html.replace(new RegExp(`<\\?(?:!=|=)\\s*${key}\\s*\\?>`, 'g'), safeJson);
  }
  return html;
}

export async function kypasAuthenticateAndBoot(req = {}) {
  try {
    const mode = String(req.mode || 'pin').trim().toLowerCase();
    const deepLink = req.deepLink || {};

    let emp = null;
    let sessionToken = '';
    let expiresAtMs = 0;

    if (mode === 'token') {
      const rec = await getSessionRecord(req.token);
      if (!rec) return { ok: false, reason: 'token_expired' };
      emp = await findEmployeeByCodeOrId(rec.emp_id);
      if (!emp || !isEmployeeActive(emp)) return { ok: false, reason: 'account_inactive', error: 'Account inactive.' };
      sessionToken = String(req.token).trim();
      expiresAtMs = Number(rec.expires_at_ms);
    } else {
      const empCode = normCode(req.empCode);
      const pin = String(req.pin || '').trim();
      if (!empCode) return { ok: false, error: 'Enter your Employee Code.' };

      const { data: failRow } = await supabase.from('auth_failures').select('*').eq('emp_code', empCode).maybeSingle();
      if (failRow && Number(failRow.locked_until_ms || 0) > Date.now()) {
        const minsLeft = Math.max(1, Math.ceil((Number(failRow.locked_until_ms) - Date.now()) / 60000));
        return { ok: false, error: `Too many incorrect attempts. Try again in ${minsLeft} minute(s).` };
      }

      emp = await findEmployeeByCodeOrId(empCode);
      if (!emp || !isEmployeeActive(emp)) {
        return { ok: false, error: `Employee Code "${empCode}" not found or inactive.` };
      }

      if (!emp.pin_hash || !emp.pin_salt) {
        return {
          ok: false,
          needsPinSetup: true,
          hasMobileOnFile: Boolean(normMobileLast10(emp.mobile_number)),
          empCode: emp.employee_code,
          fullName: emp.full_name,
          role: String(emp.role || '').toLowerCase()
        };
      }

      if (!AUTH_CONFIG.PIN_REGEX.test(pin)) {
        return { ok: false, error: 'Enter your 4–6 digit numeric PIN.' };
      }

      const candidate = computePinHash(pin, emp.pin_salt, emp.id);
      if (!constantTimeEquals(candidate, emp.pin_hash)) {
        const nextCount = (failRow ? Number(failRow.fail_count || 0) : 0) + 1;
        const lockedUntilMs = nextCount >= AUTH_CONFIG.MAX_FAILED_ATTEMPTS ? Date.now() + AUTH_CONFIG.LOCKOUT_MS : 0;
        await supabase.from('auth_failures').upsert({
          emp_code: empCode,
          fail_count: nextCount,
          locked_until_ms: lockedUntilMs
        });
        const rem = Math.max(0, AUTH_CONFIG.MAX_FAILED_ATTEMPTS - nextCount);
        return {
          ok: false,
          error: rem > 0 ? `Incorrect PIN. ${rem} attempt(s) remaining.` : 'Too many incorrect attempts. Locked for 15 minutes.'
        };
      }

      await supabase.from('auth_failures').delete().eq('emp_code', empCode);
      const sess = await createSessionForEmployee(emp);
      sessionToken = sess.token;
      expiresAtMs = sess.record.expires_at_ms;
    }

    const role = String(emp.role || '').trim().toLowerCase();
    const roleTemplates = {
      telecaller: 'UI_Telecaller',
      sales: 'UI_Sales',
      quotation: 'UI_Quotation',
      design: 'UI_Design',
      procurement: 'UI_Procurement',
      manager: 'UI_Manager'
    };
    const templateName = roleTemplates[role] || 'UI_Manager';
    const allEmployees = (await getTableData('Employees')).filter(isEmployeeActive).map(sanitizeEmployee);

    const initPayload = {
      appTitle: 'Leads & Performance OS',
      serverTimeIST: nowIST(),
      todayIST: todayDateStrIST(),
      role,
      currentUser: sanitizeEmployee(emp),
      employees: allEmployees,
      sessionToken,
      expiresAtMs,
      deepLink: {
        leadId: String(deepLink.leadId || '').trim(),
        taskId: String(deepLink.taskId || '').trim()
      },
      data: { ok: true, fastShell: true }
    };

    const portalHtml = renderHtmlView(templateName, { INIT_JSON: initPayload });
    return {
      ok: true,
      sessionToken,
      expiresAtMs,
      empId: emp.id,
      empCode: emp.employee_code,
      fullName: emp.full_name,
      role,
      portalHtml
    };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

export async function kypasSetupFirstPin(req = {}) {
  try {
    const empCode = normCode(req.empCode);
    const mobile = normMobileLast10(req.mobile);
    const pin = String(req.pin || '').trim();
    const confirmPin = String(req.confirmPin || '').trim();
    if (!empCode) return { ok: false, error: 'Enter your Employee Code.' };
    if (!AUTH_CONFIG.PIN_REGEX.test(pin)) {
      return { ok: false, error: 'PIN must be 4–6 numeric digits.' };
    }
    if (pin !== confirmPin) return { ok: false, error: 'PIN and Confirm PIN do not match.' };

    const emp = await findEmployeeByCodeOrId(empCode);
    if (!emp || !isEmployeeActive(emp)) {
      return { ok: false, error: `Employee Code "${empCode}" not found or inactive.` };
    }
    if (emp.pin_hash || emp.pin_salt) {
      return { ok: false, error: 'A PIN is already set. Sign in with your existing PIN.' };
    }
    if (!mobile || mobile !== normMobileLast10(emp.mobile_number)) {
      return { ok: false, error: 'Mobile number does not match the number on file.' };
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const updated = await updateRecordById('Employees', emp.id, {
      pin_salt: salt,
      pin_hash: computePinHash(pin, salt, emp.id),
      pin_display: pin
    });
    if (!updated) throw new Error('Could not save the new PIN.');

    return await kypasAuthenticateAndBoot({ mode: 'pin', empCode, pin, deepLink: req.deepLink || {} });
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

export async function kypasLogoutSession(sessionToken = '') {
  const token = String(sessionToken || '').trim();
  if (!token) return { ok: true };

  const { error } = await supabase.from('auth_sessions').delete().eq('token', token);
  if (error) throw new Error(`Session logout failed: ${error.message}`);
  return { ok: true };
}