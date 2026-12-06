'use strict';
const { currentDryRun } = require('./config');

async function forwardToMake({ targets, payloadToMake, messageId }) {
  const results = await Promise.allSettled(targets.map(async (target) => {
    if (currentDryRun()) return { skippedForDryRun: true };
    const response = await fetch(target.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payloadToMake),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      throw Object.assign(new Error('Webhook returned non-2xx status'), { status: response.status });
    }
    return response.status;
  }));

  const skippedForDryRun = results.filter((r) => r.status === 'fulfilled' && r.value?.skippedForDryRun).length;
  const attempted = results.filter((r) => r.status === 'rejected' || !r.value?.skippedForDryRun);

  if (!attempted.length) {
    return { makeStatus: 'dry_run', skippedForDryRun, successCount: 0, failureStatuses: [] };
  }

  const successCount = attempted.filter((r) => r.status === 'fulfilled').length;
  const failureStatuses = attempted.filter((r) => r.status === 'rejected').map((r) => r.reason?.status ?? null);
  const makeStatus = skippedForDryRun || successCount !== targets.length
    ? (successCount > 0 ? 'partial_failure' : 'failed')
    : 'sent';

  console.info('[handler] Completed Make fan-out', {
    messageId,
    targetCount: targets.length,
    successCount,
    failureCount: attempted.length - successCount,
    skippedForDryRun,
    failureStatuses,
  });

  return { makeStatus, skippedForDryRun, successCount, failureStatuses };
}

module.exports = { forwardToMake };
