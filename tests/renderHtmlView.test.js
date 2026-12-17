import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.SUPABASE_URL ||= 'http://127.0.0.1:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key';

const { renderHtmlView } = await import('../lib/auth.js');

test('renders manager includes and exposes the boot payload as executable JavaScript', () => {
  const payload = {
    currentUser: { id: 'employee-test' },
    text: '</script><script>alert(1)</script>'
  };
  const html = renderHtmlView('UI_Manager', { INIT_JSON: payload });

  assert.match(html, /window\.__KYPAS_INIT__ = \{"currentUser":\{"id":"employee-test"\},"text":"\\u003c\/script>/);
  assert.match(html, /window\.__kypasRenderManagerCharts/);
  assert.match(html, /id="btnOpenAssignTaskPanel"/);
  assert.match(html, /id="btnRunBackupNow"/);
  assert.match(html, /id="btnOpenAddEmpPanel"/);
  assert.doesNotMatch(html, /<\?!=\s*include\(['"]JS_Manager['"]/);
  assert.doesNotMatch(html, /<\?(?:!=|=)\s*INIT_JSON\s*\?>/);
});
