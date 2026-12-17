import {
  kypasAuthenticateAndBoot,
  kypasSetupFirstPin,
  kypasLogoutSession
} from '../lib/auth.js';
import {
  getManagerDashboardSnapshot,
  getManagerEmployeeReport,
  getManagerPipelineLeads,
  getManagerPeriodAnalytics,
  getManagerGovernanceData,
  getManagerAssignedTasks,
  managerCreateLead,
  getManagerLeadDetail,
  syncManagerPortalData
} from '../lib/manager.js';

const RPC_HANDLERS = {
  kypasAuthenticateAndBoot,
  kypasSetupFirstPin,
  kypasLogoutSession,
  getManagerDashboardSnapshot,
  getManagerEmployeeReport,
  getManagerPipelineLeads,
  getManagerPeriodAnalytics,
  getManagerGovernanceData,
  getManagerAssignedTasks,
  managerCreateLead,
  getManagerLeadDetail,
  syncManagerPortalData
};

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  try {
    const { fn, args = [] } = req.body || {};
    const targetFn = RPC_HANDLERS[fn];
    if (typeof targetFn !== 'function') {
      return res.status(400).json({ ok: false, error: `Unknown RPC method: ${fn}` });
    }

    const result = await targetFn(...(Array.isArray(args) ? args : []));
    return res.status(200).json(result);
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err && err.message ? err.message : String(err)
    });
  }
}