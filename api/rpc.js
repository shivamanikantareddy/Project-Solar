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
  saveManagerEmployee,
  getManagerLeadDetail,
  syncManagerPortalData
} from '../lib/manager.js';
import {
  getTelecallerInitialPayload,
  syncTelecallerPortalData,
  telecallerUpdateAssignedTask,
  telecallerTransferLead,
  telecallerLogCall,
  telecallerCreateLead,
  telecallerUpdateLead,
  telecallerArchiveLead,
  telecallerBulkImport,
  telecallerRequalifyLead,
  telecallerUpdateDisqualifiedLead
} from '../lib/telecaller.js';
import {
  getSalesFastPayload,
  syncSalesPortalData,
  getSalesLeadLogs,
  salesUpdateAssignedTask,
  updateSalesInlineLoanStatus,
  approveAndSendSalesDeliverable,
  reassignSalesDeliverableTask,
  submitSalesSiteSurvey,
  attachSalesSurveyMedia,
  updateSalesDealAndLoan,
  updateSalesLeadDetails,
  archiveSalesLead,
  createSalesFieldLead
} from '../lib/sales.js';
import {
  getEngineeringInitialPayload,
  syncEngineeringPortalData,
  updateEngineeringAssignedTaskStatus,
  updateEngineeringDeliverable
} from '../lib/engineering.js';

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
  saveManagerEmployee,
  getManagerLeadDetail,
  syncManagerPortalData,
  getTelecallerInitialPayload,
  syncTelecallerPortalData,
  telecallerUpdateAssignedTask,
  telecallerTransferLead,
  telecallerLogCall,
  telecallerCreateLead,
  telecallerUpdateLead,
  telecallerArchiveLead,
  telecallerBulkImport,
  telecallerRequalifyLead,
  telecallerUpdateDisqualifiedLead,
  getSalesFastPayload,
  syncSalesPortalData,
  getSalesLeadLogs,
  salesUpdateAssignedTask,
  updateSalesInlineLoanStatus,
  approveAndSendSalesDeliverable,
  reassignSalesDeliverableTask,
  submitSalesSiteSurvey,
  attachSalesSurveyMedia,
  updateSalesDealAndLoan,
  updateSalesLeadDetails,
  archiveSalesLead,
  createSalesFieldLead,
  getEngineeringInitialPayload,
  syncEngineeringPortalData,
  updateEngineeringAssignedTaskStatus,
  updateEngineeringDeliverable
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