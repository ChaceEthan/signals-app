'use strict';
// Shared fetch helpers for market-data providers: typed errors the scan can
// report per instrument, and a hard timeout so one hung provider request
// cannot stall the whole scan.

class MarketDataError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code || 'market_data_error';
  }
}

async function fetchWithTimeout(fetchImpl, url, opts = {}, timeoutMs = 10000) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (controller) controller.abort();
      reject(new MarketDataError(`fetch timed out after ${timeoutMs}ms`, 'timeout'));
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      fetchImpl(url, controller ? { ...opts, signal: controller.signal } : opts),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { MarketDataError, fetchWithTimeout };
