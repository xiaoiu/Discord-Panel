'use strict';
const { currentDryRun, isValidMakeUrl } = require('./config');

async function forwardToMake({ targets, payloadToMake, messageId, dryRunSnapshot }) {
  // SEC-23: Snapshot dryRun once per message fan-out to avoid split-brain partial delivery
  const isDry = typeof dryRunSnapshot === 'boolean' ? dryRunSnapshot : currentDryRun();
  if (isDry) {
    return {
      makeStatus: 'dry_run',
      skippedForDryRun: targets.length,
      successCount: 0,
      failureStatuses: [],
    };
  }

  const bodyJson = JSON.stringify(payloadToMake);
  const results = await Promise.allSettled(targets.map(async (target) => {
    if (!isValidMakeUrl(target.url)) {
      throw Object.assign(new Error('Target URL rejected by Make domain allowlist'), { status: null });
    }
    let response;
    try {
      // SEC-12: Block 30x redirects (`redirect: 'error'`) to prevent SSRF redirect to internal hosts
      response = await fetch(target.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bodyJson,
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {
        throw Object.assign(new Error('Webhook returned non-2xx status'), { status: response.status });
      }
      return response.status;
    } finally {
      await response?.body?.cancel?.().catch(() => {});
    }
  }));

  const successCount = results.filter((r) => r.status === 'fulfilled').length;
  const failureStatuses = results.filter((r) => r.status === 'rejected').map((r) => r.reason?.status ?? null);
  const makeStatus = successCount !== targets.length
    ? (successCount > 0 ? 'partial_failure' : 'failed')
    : 'sent';

  console.info('[handler] Completed Make fan-out', {
    messageId,
    targetCount: targets.length,
    successCount,
    failureCount: targets.length - successCount,
    skippedForDryRun: 0,
    failureStatuses,
  });

  return { makeStatus, skippedForDryRun: 0, successCount, failureStatuses };
}

module.exports = { forwardToMake };
