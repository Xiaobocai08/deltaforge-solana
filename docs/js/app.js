/**
 * DELTAFORGE Terminal Controller
 * Wires 100% live Solana Mainnet, Pyth On-Chain, Jupiter Perps, Jupiter Prediction Markets,
 * and cross-venue funding feeds into the interactive 4-module quant terminal.
 */

import {
  fetchSolanaNetworkState,
  fetchPerpScannerLive,
  fetchPredictionMarketsLive,
  inspectSolanaWallet,
  simulateSolanaTransaction
} from './lib/feeds.js';

import {
  computePerpMetrics,
  computeCrossHedge,
  runPortfolioStressLab,
  buildStressReportCsv
} from './lib/quant.js';

import {
  buildDeltaForgeHedgeTx,
  buildSolanaBlinkSpec,
  DEFAULT_SIMULATION_PAYER,
  isValidSolanaPubkey
} from './lib/solana-tx.js';

import {
  renderPayoffChart,
  renderFundingBarChart,
  renderStressChart
} from './charts.js';

// ---- Application State ----
const state = {
  activeTab: 'hedger',
  network: null,
  perps: [],
  pythSlot: 0,
  activeSources: [],
  predictions: [],
  predSource: '',
  walletPubkey: null,
  walletProvider: null,

  // Cross-Hedger inputs
  selectedSymbol: 'SOL',
  side: 'LONG',
  collateralUsd: 2000,
  leverage: 5,
  horizonDays: 14,
  coverageRatio: 0.85,
  macroShockPct: -18,
  predFilter: 'matched',
  selectedContractId: null,

  // Computed outputs
  currentPerp: null,
  currentHedge: null,

  // Stress Lab state
  stressSpotPct: -15,
  stressPythMult: 3,
  stressFundMult: 5,
  portfolioLegs: [],
  lastStressReport: null,

  // Atomic Ticket state
  priorityTier: 'fast',
  jitoTipLamports: 10_000,
  slippageBps: 25,
  lastBuiltTx: null,
  lastSimResult: null
};

const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.remove('show'), 2800);
}

function fmtUsd(v, decimals = 2) {
  if (!Number.isFinite(v)) return '—';
  const sign = v < 0 ? '-' : '';
  return `${sign}$${Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
}

function fmtCompactUsd(v) {
  if (!Number.isFinite(v) || v === 0) return '$0';
  const sign = v < 0 ? '-' : '';
  const a = Math.abs(v);
  if (a >= 1e9) return `${sign}$${(a / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${sign}$${(a / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `${sign}$${(a / 1e3).toFixed(1)}K`;
  return `${sign}$${a.toFixed(0)}`;
}

function fmtPx(p) {
  if (!Number.isFinite(p) || p <= 0) return '—';
  if (p >= 1000) return `$${p.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (p >= 1) return `$${p.toFixed(2)}`;
  return `$${p.toFixed(4)}`;
}

function fmtPct(v, decimals = 1, showPlus = true) {
  if (!Number.isFinite(v)) return '—';
  const sign = showPlus && v > 0 ? '+' : '';
  return `${sign}${v.toFixed(decimals)}%`;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ---- Tab Navigation ----
function switchTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    const active = btn.dataset.tab === tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.view-panel').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${tab}`);
  });
  // Re-render canvas charts cleanly after panel becomes visible
  requestAnimationFrame(() => {
    if (tab === 'hedger' && state.currentHedge) {
      renderPayoffChart($('canvas-payoff'), $('tooltip-payoff'), state.currentHedge);
    } else if (tab === 'scanner') {
      renderFundingBarChart($('canvas-funding'), state.perps);
    } else if (tab === 'stress') {
      renderStressLab();
    } else if (tab === 'ticket') {
      renderTicketView();
    }
  });
}

// ---- Best Shield Contract Matching ----
function pickBestContractFor(symbol, side, targetPriceOverride = null) {
  const mkt = state.perps.find((m) => m.symbol === symbol);
  const spot = mkt?.markPrice || 60;
  const wantDir = side === 'LONG' ? 'down' : 'up';

  const sameAsset = state.predictions.filter(
    (c) => c.contractType === 'price_barrier' && c.asset === symbol && c.direction === wantDir
  );
  if (sameAsset.length) {
    if (targetPriceOverride !== null && targetPriceOverride > 0) {
      // Match strike closest to the leg's actual liquidation price (optimal liquidation-barrier shield!)
      const sorted = [...sameAsset].sort(
        (a, b) => Math.abs((a.strike || 0) - targetPriceOverride) - Math.abs((b.strike || 0) - targetPriceOverride)
      );
      return sorted[0];
    }
    // For Cross-Hedger default: prefer high-convexity shields (YES ask in [0.10, 0.36] => 1.8x..9x capital efficiency!)
    const convex = sameAsset.filter((c) => c.buyYes >= 0.10 && c.buyYes <= 0.36);
    const pool = convex.length ? [...convex] : [...sameAsset];
    const targetStrike = side === 'LONG' ? spot * 0.72 : spot * 1.18;
    pool.sort((a, b) => Math.abs((a.strike || 0) - targetStrike) - Math.abs((b.strike || 0) - targetStrike));
    return pool[0];
  }

  // Next try any direct barrier on same asset
  const anyAsset = state.predictions.filter((c) => c.asset === symbol && c.contractType === 'price_barrier');
  if (anyAsset.length) return anyAsset[0];

  // Fallback to top liquid macro catalyst (e.g. Fed Decision) or BTC barrier
  const macro = state.predictions.find((c) => /fed decision/i.test(c.eventTitle) && c.buyYes >= 0.15 && c.buyYes <= 0.85);
  return macro || state.predictions[0] || null;
}

// ---- Live Sync ----
async function syncAllLiveFeeds() {
  const btn = $('btn-refresh');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '↻ Syncing…';
  }

  try {
    const [netRes, perpRes, predRes] = await Promise.allSettled([
      fetchSolanaNetworkState(),
      fetchPerpScannerLive(),
      fetchPredictionMarketsLive()
    ]);

    if (netRes.status === 'fulfilled') {
      state.network = netRes.value;
    }
    if (perpRes.status === 'fulfilled') {
      state.perps = perpRes.value.markets;
      state.pythSlot = perpRes.value.pythSlot;
      state.activeSources = perpRes.value.activeSources;
    }
    if (predRes.status === 'fulfilled') {
      state.predictions = predRes.value.contracts;
      state.predSource = predRes.value.source;
    }

    // Populate market dropdown once or preserve selection
    populateMarketSelector();

    // Ensure a valid prediction contract is selected
    if (!state.selectedContractId || !state.predictions.some((c) => c.id === state.selectedContractId)) {
      const best = pickBestContractFor(state.selectedSymbol, state.side);
      state.selectedContractId = best?.id || null;
    }

    // Initialize default 3-leg live stress book if empty
    if (!state.portfolioLegs.length && state.perps.length) {
      buildDefaultStressBook();
    }

    renderHeaderTelemetry();
    recomputeAndRenderHedger();
    renderScannerView();
    renderStressLab();
    renderTicketView();

    showToast(`Synced live Solana slot ${state.network?.slot?.toLocaleString() || 'Mainnet'} · ${state.predictions.length} prediction markets`);
  } catch (err) {
    console.error('Sync failed:', err);
    showToast(`Live sync warning: ${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '↻ Sync Live';
    }
  }
}

function populateMarketSelector() {
  const sel = $('inp-market');
  if (!sel || !state.perps.length) return;
  const prev = state.selectedSymbol;
  sel.innerHTML = state.perps
    .map((m) => `<option value="${m.symbol}">${m.perp}${m.hasJupiterPerps ? ' (JUP)' : ''} · ${fmtPx(m.markPrice)}</option>`)
    .join('');
  sel.value = state.perps.some((m) => m.symbol === prev) ? prev : state.perps[0].symbol;
  state.selectedSymbol = sel.value;
}

function renderHeaderTelemetry() {
  const dot = $('live-status-dot');
  if (state.network?.slot) {
    $('hdr-slot').textContent = state.network.slot.toLocaleString();
    dot?.classList.remove('warn');
  }

  const bySym = Object.fromEntries(state.perps.map((m) => [m.symbol, m]));
  for (const sym of ['SOL', 'BTC', 'ETH']) {
    const m = bySym[sym];
    const pxEl = $(`hdr-${sym.toLowerCase()}`);
    const cfEl = $(`hdr-${sym.toLowerCase()}-conf`);
    if (m && pxEl) {
      pxEl.textContent = fmtPx(m.markPrice);
      pxEl.className = `mono ${m.change24hPct >= 0 ? 'text-mint' : 'text-rose'}`;
      if (cfEl) cfEl.textContent = `±${m.pythConfBps.toFixed(1)}bps`;
    }
  }

  const jupVol = state.perps.reduce((s, m) => s + (m.jupVolume24hUsd || 0), 0);
  $('hdr-jup-vol').textContent = fmtCompactUsd(jupVol);
  $('hdr-pred-count').textContent = `${state.predictions.length} Live`;
  $('hdr-sources').textContent = `${state.activeSources.length + 1} Live Mainnet Feeds`;
  $('hdr-updated').textContent = `UTC ${new Date().toISOString().slice(11, 19)}`;
}

// ---- VIEW 1: CROSS-HEDGER ----
function getFilteredContracts() {
  const all = state.predictions;
  const f = state.predFilter;
  let list;
  if (f === 'matched') {
    list = all.filter((c) => c.asset === state.selectedSymbol || /fed decision/i.test(c.eventTitle));
    if (list.length < 4) list = all.filter((c) => c.contractType === 'price_barrier' || c.category === 'economics');
  } else if (f === 'barrier') {
    list = all.filter((c) => c.contractType === 'price_barrier');
  } else if (f === 'macro') {
    list = all.filter((c) => c.category === 'economics' || c.contractType === 'macro_catalyst');
  } else {
    list = all;
  }
  return list.slice(0, 24);
}

function renderContractList() {
  const box = $('contract-list');
  if (!box) return;
  const list = getFilteredContracts();
  $('lbl-pred-source').textContent = state.predSource.includes('Jupiter') ? 'Jupiter Prediction' : 'Polymarket Gamma';

  if (!list.length) {
    box.innerHTML = '<div class="text-muted" style="padding:8px;">No matching live contracts in this filter.</div>';
    return;
  }

  box.innerHTML = list.map((c) => {
    const selected = c.id === state.selectedContractId;
    const mult = ((1 - c.buyYes) / c.buyYes).toFixed(2);
    const badgeClass = c.contractType === 'price_barrier' ? 'pill-mint' : 'pill-violet';
    const badgeText = c.contractType === 'price_barrier' ? `${c.asset} BARRIER` : 'CATALYST';
    return `
      <button type="button" class="contract-card ${selected ? 'selected' : ''}" data-cid="${escapeHtml(c.id)}">
        <div class="contract-top">
          <span class="contract-title" title="${escapeHtml(c.eventTitle + ' — ' + c.marketTitle)}">${escapeHtml(c.displayLabel)}</span>
          <span class="pill ${badgeClass}" style="padding:1px 5px; font-size:9.5px;">${badgeText}</span>
        </div>
        <div class="contract-meta">
          <span>YES <strong class="text-mint">$${c.buyYes.toFixed(3)}</strong> · NO $${c.buyNo.toFixed(3)}</span>
          <span>${mult}× · Vol ${fmtCompactUsd(c.volumeUsd)}</span>
        </div>
      </button>
    `;
  }).join('');

  box.querySelectorAll('.contract-card').forEach((card) => {
    card.addEventListener('click', () => {
      state.selectedContractId = card.dataset.cid;
      recomputeAndRenderHedger();
    });
  });
}

function recomputeAndRenderHedger() {
  const mkt = state.perps.find((m) => m.symbol === state.selectedSymbol);
  const contract = state.predictions.find((c) => c.id === state.selectedContractId) || state.predictions[0];
  if (!mkt || !contract) return;

  state.selectedContractId = contract.id;
  renderContractList();

  // Show macro jump beta slider only for macro/catalyst contracts or cross-asset shields
  const needsBeta = contract.contractType !== 'price_barrier' || contract.asset !== mkt.symbol;
  $('macro-shock-wrap').style.display = needsBeta ? 'block' : 'none';

  const hourlyBorrowPct = state.side === 'LONG' ? mkt.longBorrowHourlyPct : mkt.shortBorrowHourlyPct;
  const perp = computePerpMetrics({
    symbol: mkt.symbol,
    side: state.side,
    entryPrice: mkt.markPrice,
    collateralUsd: state.collateralUsd,
    leverage: state.leverage,
    mmr: mkt.mmr,
    openFeePct: mkt.openFeePct,
    hourlyBorrowPct,
    hourlyFundingRate: mkt.hourlyFundingRate,
    horizonDays: state.horizonDays,
    pythConfBps: mkt.pythConfBps
  });

  const hedge = computeCrossHedge({
    perp,
    contract,
    coverageRatio: state.coverageRatio,
    annualVol: mkt.estAnnualVol,
    macroShockPct: needsBeta ? state.macroShockPct : null
  });

  state.currentPerp = perp;
  state.currentHedge = hedge;

  // Update sidebar readouts
  $('hedger-venue-badge').textContent = mkt.hasJupiterPerps ? 'Jupiter Perps (JLP)' : 'Solana Cross-Perp';
  $('lbl-mark-px').textContent = fmtPx(mkt.markPrice);
  $('lbl-carry-apr').textContent = `Carry ${fmtPct(perp.netCarryAprPct, 1)}`;
  $('lbl-notional').textContent = `Notional: ${fmtUsd(perp.notionalUsd, 0)} (${perp.sizeBase.toFixed(mkt.markPrice > 500 ? 3 : 1)} ${mkt.symbol})`;
  $('lbl-leverage').textContent = `${state.leverage.toFixed(1)}×`;
  $('lbl-horizon').textContent = `${state.horizonDays}d`;
  $('lbl-coverage').textContent = `${Math.round(state.coverageRatio * 100)}%`;
  $('lbl-macro-shock').textContent = fmtPct(state.macroShockPct, 0);

  // Update Top 4 KPI cards
  const extraBufferPct = Math.abs(hedge.shieldedRuinPrice - perp.liqPrice) / perp.entryPrice * 100;
  $('kpi-liq-shift').innerHTML = `<span class="text-rose">${fmtPx(perp.liqPrice)}</span> <span class="text-dim">→</span> <span class="text-mint">${fmtPx(hedge.shieldedRuinPrice)}</span>`;
  $('kpi-buffer-pill').textContent = `+${extraBufferPct.toFixed(1)}% Buffer`;
  $('kpi-liq-sub').textContent = `Unhedged dist ${perp.liqDistancePct.toFixed(1)}% · ADL warn ${fmtPx(perp.adlWarningPrice)}`;

  $('kpi-prob-shift').innerHTML = `<span class="text-rose">${hedge.unhedgedLiqProbPct.toFixed(1)}%</span> <span class="text-dim">→</span> <span class="text-cyan">${hedge.shieldedRuinProbPct.toFixed(1)}%</span>`;
  $('kpi-prob-pill').textContent = `-${Math.max(0, hedge.ruinRiskReductionPct).toFixed(0)}% Ruin Risk`;
  $('kpi-prob-sub').textContent = `σ=${(mkt.estAnnualVol * 100).toFixed(0)}% · ${hedge.horizonDays.toFixed(0)}d GBM reflection`;

  $('kpi-side-pill').textContent = `BUY ${hedge.hedgeSide} @ $${hedge.shareAskPrice.toFixed(3)}`;
  $('kpi-shield-shares').textContent = `${hedge.optimalShares.toLocaleString()} shares`;
  $('kpi-shield-cost').textContent = `Cost ${fmtUsd(hedge.shieldCostUsd)} (${hedge.shieldCostPctOfCollateral.toFixed(1)}% col) → Pays ${fmtUsd(hedge.grossPayoutIfTriggeredUsd, 0)}`;

  $('kpi-efficiency').innerHTML = `<span class="text-mint">${hedge.capitalEfficiencyRatio.toFixed(2)}×</span>`;
  $('kpi-delta-pill').textContent = `Δ Offset ${hedge.netDeltaReductionPct.toFixed(0)}%`;
  $('kpi-efficiency-sub').textContent = `Net +${fmtUsd(hedge.netShieldProfitIfTriggeredUsd, 0)} on trigger · BE ${fmtPx(hedge.breakevenSpot)}`;

  // Strategy Comparison Table — evaluate right across the triggered barrier!
  const isDownBarrier = hedge.contract.contractType === 'price_barrier' && hedge.contract.direction === 'down';
  const isUpBarrier = hedge.contract.contractType === 'price_barrier' && hedge.contract.direction === 'up';
  const triggeredCurve = hedge.curve.filter((pt) =>
    isDownBarrier ? pt.spot <= hedge.triggerSpot : isUpBarrier ? pt.spot >= hedge.triggerSpot : true
  );
  const searchPool = triggeredCurve.length ? triggeredCurve : hedge.curve;
  const triggerPt = searchPool.reduce((best, pt) =>
    Math.abs(pt.spot - hedge.triggerSpot) < Math.abs(best.spot - hedge.triggerSpot) ? pt : best
  );
  $('tbody-comparison').innerHTML = `
    <tr>
      <td style="padding:5px 6px;"><strong>Unhedged ${perp.symbol}</strong></td>
      <td class="num" style="padding:5px 6px;">${fmtUsd(perp.collateralUsd, 0)}</td>
      <td class="num text-rose" style="padding:5px 6px;">${fmtPx(perp.liqPrice)}</td>
      <td class="num text-rose" style="padding:5px 6px;">${hedge.unhedgedLiqProbPct.toFixed(1)}%</td>
      <td class="num text-rose" style="padding:5px 6px;">${fmtUsd(triggerPt.unhedgedPnl, 0)}</td>
    </tr>
    <tr>
      <td style="padding:5px 6px;">Extra Margin (+${fmtUsd(hedge.shieldCostUsd, 0)})</td>
      <td class="num" style="padding:5px 6px;">${fmtUsd(hedge.totalCapitalAtRisk, 0)}</td>
      <td class="num text-cyan" style="padding:5px 6px;">${fmtPx(hedge.extraMarginLiqPrice)}</td>
      <td class="num text-cyan" style="padding:5px 6px;">${hedge.extraMarginLiqProbPct.toFixed(1)}%</td>
      <td class="num text-amber" style="padding:5px 6px;">${fmtUsd(triggerPt.extraMarginPnl, 0)}</td>
    </tr>
    <tr style="background:rgba(20,241,149,0.06);">
      <td style="padding:5px 6px;"><strong class="text-mint">DeltaForge Shield</strong></td>
      <td class="num" style="padding:5px 6px;">${fmtUsd(hedge.totalCapitalAtRisk, 0)}</td>
      <td class="num text-mint" style="padding:5px 6px;">${fmtPx(hedge.shieldedRuinPrice)}</td>
      <td class="num text-mint" style="padding:5px 6px;"><strong>${hedge.shieldedRuinProbPct.toFixed(1)}%</strong></td>
      <td class="num ${triggerPt.hedgedPnl >= 0 ? 'text-mint' : 'text-cyan'}" style="padding:5px 6px;"><strong>${fmtUsd(triggerPt.hedgedPnl, 0)}</strong></td>
    </tr>
  `;

  // Microstructure Card
  $('badge-contract-id').textContent = contract.id;
  $('microstructure-box').innerHTML = `
    <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px 14px; font-size:11.5px;">
      <div><span class="text-muted">Contract:</span><br/><strong>${escapeHtml(contract.displayLabel)}</strong></div>
      <div><span class="text-muted">Trigger Basis:</span><br/><strong class="text-violet">${escapeHtml(hedge.triggerBasisLabel)}</strong></div>
      <div><span class="text-muted">YES Bid / Ask:</span><br/><span class="mono">$${contract.sellYes.toFixed(3)} / $${contract.buyYes.toFixed(3)} (${contract.spreadBps} bps)</span></div>
      <div><span class="text-muted">NO Bid / Ask:</span><br/><span class="mono">$${contract.sellNo.toFixed(3)} / $${contract.buyNo.toFixed(3)}</span></div>
      <div><span class="text-muted">Pyth On-Chain Haircut:</span><br/><span class="mono text-amber">±${mkt.pythConfBps.toFixed(1)} bps (${fmtUsd(perp.pythHaircutUsd)})</span></div>
      <div><span class="text-muted">Horizon Carry (${state.horizonDays}d):</span><br/><span class="mono">${fmtUsd(perp.totalCarryUsd)} (Open ${fmtUsd(perp.openFeeUsd)})</span></div>
    </div>
  `;

  // Render High-DPI Payoff Chart
  renderPayoffChart($('canvas-payoff'), $('tooltip-payoff'), hedge);
}

// ---- VIEW 2: PERPS & FUNDING SCANNER ----
function renderScannerView() {
  if (!state.perps.length) return;
  const jupVol = state.perps.reduce((s, m) => s + (m.jupVolume24hUsd || 0), 0);
  const jupLiq = state.perps.reduce((s, m) => s + (m.jupAvailLiqUsd || 0), 0);
  const avgFund = state.perps.reduce((s, m) => s + m.fundingAprPct, 0) / state.perps.length;
  const solMkt = state.perps.find((m) => m.symbol === 'SOL');

  $('scan-jup-vol').textContent = fmtCompactUsd(jupVol);
  $('scan-jup-liq').textContent = fmtCompactUsd(jupLiq);
  $('scan-avg-funding').textContent = fmtPct(avgFund, 1);
  $('scan-avg-funding').className = `kpi-value ${avgFund >= 0 ? 'text-mint' : 'text-rose'}`;
  $('scan-pyth-slot').textContent = (state.pythSlot || state.network?.slot || 0).toLocaleString();
  $('scan-pyth-conf').textContent = solMkt ? `SOL Pyth conf ±${solMkt.pythConfBps.toFixed(2)} bps (${fmtUsd(solMkt.pythConfUsd, 4)})` : 'Live Mainnet RPC';

  $('tbody-scanner').innerHTML = state.perps.map((m) => `
    <tr>
      <td>
        <strong>${m.perp}</strong>
        ${m.hasJupiterPerps ? '<span class="pill pill-mint" style="margin-left:5px;padding:1px 5px;font-size:9px;">JUP JLP</span>' : '<span class="pill" style="margin-left:5px;padding:1px 5px;font-size:9px;">PERP</span>'}
      </td>
      <td class="num">
        <strong>${fmtPx(m.markPrice)}</strong>
        <span class="${m.change24hPct >= 0 ? 'text-mint' : 'text-rose'}" style="margin-left:5px;font-size:10.5px;">${fmtPct(m.change24hPct, 1)}</span>
      </td>
      <td class="num">
        ${fmtPx(m.oraclePrice)}
        <span class="text-dim" style="font-size:10.5px;">±${m.pythConfBps.toFixed(1)}bp</span>
      </td>
      <td class="num ${Math.abs(m.basisBps) > 8 ? 'text-amber' : 'text-muted'}">${m.basisBps >= 0 ? '+' : ''}${m.basisBps.toFixed(1)}</td>
      <td class="num text-cyan">${m.longBorrowAprPct.toFixed(1)}% / ${m.shortBorrowAprPct.toFixed(1)}%</td>
      <td class="num">${m.longUtilizationPct !== null ? `${m.longUtilizationPct.toFixed(1)}% / ${m.shortUtilizationPct.toFixed(1)}%` : '<span class="text-dim">Cross</span>'}</td>
      <td class="num ${m.fundingAprPct >= 0 ? 'text-mint' : 'text-rose'}"><strong>${fmtPct(m.fundingAprPct, 1)}</strong></td>
      <td class="num">${fmtCompactUsd(m.totalVolume24hUsd)}</td>
      <td class="num">
        <button type="button" class="btn btn-xs btn-primary scan-hedge-btn" data-sym="${m.symbol}">Shield →</button>
      </td>
    </tr>
  `).join('');

  $('tbody-scanner').querySelectorAll('.scan-hedge-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedSymbol = btn.dataset.sym;
      $('inp-market').value = state.selectedSymbol;
      const best = pickBestContractFor(state.selectedSymbol, state.side);
      if (best) state.selectedContractId = best.id;
      recomputeAndRenderHedger();
      switchTab('hedger');
      showToast(`Loaded ${state.selectedSymbol}-PERP with best live shield`);
    });
  });

  // Live Prediction Markets Discovery Board
  $('scan-pred-badge').textContent = `${state.predictions.length} Active Contracts`;
  $('tbody-pred-board').innerHTML = state.predictions.slice(0, 18).map((c) => {
    const mult = ((1 - c.buyYes) / c.buyYes).toFixed(2);
    return `
      <tr>
        <td title="${escapeHtml(c.eventTitle + ' — ' + c.marketTitle)}"><strong>${escapeHtml(c.displayLabel)}</strong></td>
        <td><span class="pill ${c.contractType === 'price_barrier' ? 'pill-mint' : 'pill-violet'}" style="padding:1px 6px;font-size:9.5px;">${c.contractType === 'price_barrier' ? c.asset + ' Barrier' : 'Macro'}</span></td>
        <td class="num text-mint">$${c.buyYes.toFixed(3)}</td>
        <td class="num text-rose">$${c.buyNo.toFixed(3)}</td>
        <td class="num text-cyan">${mult}×</td>
        <td class="num">${fmtCompactUsd(c.volumeUsd)}</td>
        <td class="num"><button type="button" class="btn btn-xs bind-pred-btn" data-cid="${escapeHtml(c.id)}">Bind →</button></td>
      </tr>
    `;
  }).join('');

  $('tbody-pred-board').querySelectorAll('.bind-pred-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const c = state.predictions.find((x) => x.id === btn.dataset.cid);
      if (!c) return;
      if (['SOL', 'BTC', 'ETH', 'JUP'].includes(c.asset)) {
        state.selectedSymbol = c.asset;
        $('inp-market').value = c.asset;
      }
      state.selectedContractId = c.id;
      state.predFilter = 'all';
      updateFilterChips();
      recomputeAndRenderHedger();
      switchTab('hedger');
      showToast(`Bound shield: ${c.displayLabel}`);
    });
  });

  if (state.activeTab === 'scanner') {
    renderFundingBarChart($('canvas-funding'), state.perps);
  }
}

// ---- VIEW 3: CASCADE STRESS LAB ----
function buildDefaultStressBook() {
  const specs = [
    { symbol: 'SOL', side: 'LONG', collateralUsd: 2500, leverage: 6 },
    { symbol: 'BTC', side: 'LONG', collateralUsd: 4000, leverage: 7 },
    { symbol: 'ETH', side: 'LONG', collateralUsd: 2000, leverage: 5 }
  ];
  state.portfolioLegs = specs.map((sp) => {
    const mkt = state.perps.find((m) => m.symbol === sp.symbol) || state.perps[0];
    const perp = computePerpMetrics({
      symbol: mkt.symbol,
      side: sp.side,
      entryPrice: mkt.markPrice,
      collateralUsd: sp.collateralUsd,
      leverage: sp.leverage,
      mmr: mkt.mmr,
      hourlyBorrowPct: mkt.longBorrowHourlyPct,
      hourlyFundingRate: mkt.hourlyFundingRate,
      pythConfBps: mkt.pythConfBps
    });
    // Bind each Stress Lab leg to the live prediction barrier closest to its actual liquidation zone!
    const contract = pickBestContractFor(sp.symbol, sp.side, perp.liqPrice);
    const hedge = contract ? computeCrossHedge({ perp, contract, coverageRatio: 0.85, annualVol: mkt.estAnnualVol }) : null;
    return {
      id: `${sp.symbol}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
      symbol: mkt.symbol,
      side: sp.side,
      collateralUsd: sp.collateralUsd,
      leverage: sp.leverage,
      entryPrice: mkt.markPrice,
      mmr: mkt.mmr,
      hourlyBorrowPct: mkt.longBorrowHourlyPct,
      hourlyFundingRate: mkt.hourlyFundingRate,
      pythConfBps: mkt.pythConfBps,
      shieldEnabled: !!hedge,
      shieldLabel: contract?.displayLabel || 'None',
      shieldShares: hedge?.optimalShares || 0,
      shieldCostUsd: hedge?.shieldCostUsd || 0,
      shieldStrike: contract?.strike || 0,
      shieldDirection: contract?.direction || 'down'
    };
  });
}

function renderStressLab() {
  if (!state.portfolioLegs.length) return;
  const activeLegs = state.portfolioLegs.map((l) => ({
    ...l,
    shieldShares: l.shieldEnabled ? l.shieldShares : 0,
    shieldCostUsd: l.shieldEnabled ? l.shieldCostUsd : 0
  }));

  const report = runPortfolioStressLab({
    legs: activeLegs,
    spotShockPct: state.stressSpotPct,
    pythConfMultiplier: state.stressPythMult,
    fundingShockMultiplier: state.stressFundMult
  });
  state.lastStressReport = report;
  const s = report.summary;

  $('lbl-stress-spot').textContent = fmtPct(state.stressSpotPct, 0);
  $('lbl-stress-pyth').textContent = `${state.stressPythMult.toFixed(1)}×`;
  $('lbl-stress-fund').textContent = `${state.stressFundMult.toFixed(0)}×`;

  $('stress-unhedged-eq').textContent = fmtUsd(s.unhedgedEquity, 0);
  $('stress-unhedged-pnl').textContent = `PnL ${fmtUsd(s.totalUnhedgedPnl, 0)} on ${fmtUsd(s.totalCollateral, 0)} margin`;
  $('stress-liq-badge').textContent = `${s.liquidatedUnhedgedCount}/${s.legCount} Liquidated`;

  $('stress-hedged-eq').textContent = fmtUsd(s.hedgedEquity, 0);
  $('stress-hedged-pnl').textContent = `Net PnL ${fmtUsd(s.totalHedgedPnl, 0)} · ${s.survivingHedgedCount}/${s.legCount} Surviving`;
  $('stress-rescued-badge').textContent = s.rescuedByShieldCount > 0 ? `${s.rescuedByShieldCount} Rescued` : 'Shield Active';

  $('stress-saved-usd').textContent = fmtUsd(s.savedDrawdownUsd, 0);
  $('stress-saved-usd').className = `kpi-value ${s.savedDrawdownUsd >= 0 ? 'text-mint' : 'text-amber'}`;
  $('stress-shield-offset').textContent = `Shield Net Offset: ${fmtUsd(s.totalShieldOffset, 0)}`;

  $('stress-shock-readout').textContent = fmtPct(state.stressSpotPct, 0);
  $('stress-shock-sub').textContent = `${state.stressPythMult.toFixed(1)}× Pyth Conf · ${state.stressFundMult.toFixed(0)}× Funding`;

  $('tbody-stress').innerHTML = report.legs.map((r, idx) => {
    const srcLeg = state.portfolioLegs[idx];
    return `
      <tr>
        <td><strong>${r.symbol}-PERP</strong> <span class="pill ${r.side === 'LONG' ? 'pill-mint' : 'pill-rose'}" style="padding:1px 5px;font-size:9.5px;">${r.side}</span></td>
        <td class="num">${fmtUsd(r.collateralUsd, 0)} · <strong>${r.leverage}×</strong></td>
        <td class="num">${fmtPx(r.entryPrice)} → <span class="${state.stressSpotPct >= 0 ? 'text-mint' : 'text-rose'}">${fmtPx(r.shockedSpot)}</span></td>
        <td class="num">${fmtPx(r.stressedLiqPrice)} <span class="text-dim">/ ${fmtPx(r.adlWarningPrice)}</span></td>
        <td class="num ${r.unhedgedPnlUsd >= 0 ? 'text-mint' : 'text-rose'}">${fmtUsd(r.unhedgedPnlUsd, 0)}</td>
        <td class="num">
          <span class="text-violet">${escapeHtml(srcLeg.shieldLabel)}</span><br/>
          <span class="${r.shieldNetPnlUsd >= 0 ? 'text-mint' : 'text-muted'}" style="font-size:10.5px;">${srcLeg.shieldEnabled ? fmtUsd(r.shieldNetPnlUsd, 0) : 'OFF'}</span>
        </td>
        <td class="num ${r.netPnlWithShield >= 0 ? 'text-mint' : 'text-amber'}"><strong>${fmtUsd(r.netPnlWithShield, 0)}</strong></td>
        <td class="num"><span class="status-badge status-${r.status}">${r.status.replace('_', ' ')}</span></td>
        <td class="num">
          <button type="button" class="btn btn-xs toggle-shield-btn" data-idx="${idx}">${srcLeg.shieldEnabled ? 'Shield ON' : 'Shield OFF'}</button>
          <button type="button" class="btn btn-xs remove-leg-btn" data-idx="${idx}" title="Remove leg">✕</button>
        </td>
      </tr>
    `;
  }).join('');

  $('tbody-stress').querySelectorAll('.toggle-shield-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const i = Number(btn.dataset.idx);
      state.portfolioLegs[i].shieldEnabled = !state.portfolioLegs[i].shieldEnabled;
      renderStressLab();
    });
  });

  $('tbody-stress').querySelectorAll('.remove-leg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.portfolioLegs.length <= 1) {
        showToast('Keep at least 1 leg in the Stress Lab');
        return;
      }
      state.portfolioLegs.splice(Number(btn.dataset.idx), 1);
      renderStressLab();
    });
  });

  if (state.activeTab === 'stress') {
    renderStressChart($('canvas-stress'), report);
  }
}

async function handleInspectWallet() {
  const pubkey = $('inp-wallet-inspect').value.trim();
  const outEl = $('wallet-inspect-result');
  if (!isValidSolanaPubkey(pubkey)) {
    outEl.innerHTML = '<span class="text-rose">Invalid Solana Base58 public key. Please enter a valid 32-byte address.</span>';
    return;
  }
  outEl.textContent = `Querying Solana Mainnet RPC + Jupiter Perps positions for ${pubkey.slice(0, 8)}…${pubkey.slice(-6)}…`;
  try {
    const info = await inspectSolanaWallet(pubkey);
    const posSummary = info.jupPositions.length
      ? `<span class="text-mint">${info.jupPositions.length} live Jupiter Perps open positions imported!</span>`
      : `<span>0 open Jupiter Perps positions (using Stress Lab portfolio below to simulate hedges against this wallet's margin).</span>`;

    outEl.innerHTML = `
      <span class="text-mint">✓ Verified On-Chain</span> ·
      Wallet <strong class="text-cyan">${pubkey.slice(0, 6)}…${pubkey.slice(-6)}</strong> ·
      SOL: <strong>${info.solBalance.toFixed(4)} SOL</strong> ·
      USDC: <strong>${fmtUsd(info.usdcBalance, 2)}</strong> ·
      ${posSummary}
    `;

    if (info.jupPositions.length) {
      state.portfolioLegs = info.jupPositions.map((p) => {
        const mkt = state.perps.find((m) => m.symbol === p.symbol) || state.perps[0];
        const contract = pickBestContractFor(p.symbol, p.side);
        const perp = computePerpMetrics({
          symbol: p.symbol,
          side: p.side,
          entryPrice: p.entryPrice || mkt.markPrice,
          collateralUsd: Math.max(100, p.collateralUsd),
          leverage: Math.max(1, p.leverage),
          mmr: mkt.mmr
        });
        const hedge = contract ? computeCrossHedge({ perp, contract, coverageRatio: 0.85 }) : null;
        return {
          id: p.positionPubkey || `${p.symbol}-${Date.now()}`,
          symbol: p.symbol,
          side: p.side,
          collateralUsd: Math.max(100, p.collateralUsd),
          leverage: Math.max(1, p.leverage),
          entryPrice: p.entryPrice || mkt.markPrice,
          mmr: mkt.mmr,
          hourlyBorrowPct: mkt.longBorrowHourlyPct,
          hourlyFundingRate: mkt.hourlyFundingRate,
          pythConfBps: mkt.pythConfBps,
          shieldEnabled: !!hedge,
          shieldLabel: contract?.displayLabel || 'None',
          shieldShares: hedge?.optimalShares || 0,
          shieldCostUsd: hedge?.shieldCostUsd || 0,
          shieldStrike: contract?.strike || 0,
          shieldDirection: contract?.direction || 'down'
        };
      });
      renderStressLab();
    }
    showToast(`Inspected wallet on Solana Mainnet (${info.solBalance.toFixed(2)} SOL)`);
  } catch (err) {
    outEl.innerHTML = `<span class="text-rose">Inspection error: ${escapeHtml(err.message)}</span>`;
  }
}

// ---- VIEW 4: ATOMIC SOLANA TICKET & BLINK ----
function getSelectedPriorityMicroLamports() {
  const fees = state.network?.priorityFeesMicroLamports || { eco: 1000, standard: 5000, fast: 25000, turbo: 75000 };
  return fees[state.priorityTier] ?? 25000;
}

function renderTicketView() {
  const hedge = state.currentHedge;
  const perp = state.currentPerp;
  if (!hedge || !perp) return;

  const solPx = state.perps.find((m) => m.symbol === 'SOL')?.markPrice || 60;
  const prioMicro = getSelectedPriorityMicroLamports();
  const jitoLamports = state.jitoTipLamports;

  $('tkt-leg1-title').textContent = `${perp.side} ${perp.symbol}-PERP · ${perp.leverage.toFixed(1)}×`;
  $('tkt-leg1-meta').textContent = `Collateral ${fmtUsd(perp.collateralUsd, 0)} · Notional ${fmtUsd(perp.notionalUsd, 0)} · Entry ${fmtPx(perp.entryPrice)} · Liq ${fmtPx(perp.liqPrice)}`;

  $('tkt-leg2-title').textContent = `BUY ${hedge.hedgeSide} · ${hedge.contract.displayLabel}`;
  $('tkt-leg2-meta').textContent = `${hedge.optimalShares.toLocaleString()} shares @ $${hedge.shareAskPrice.toFixed(3)} · Cost ${fmtUsd(hedge.shieldCostUsd)} · Max Payout ${fmtUsd(hedge.grossPayoutIfTriggeredUsd, 0)}`;

  $('lbl-prio-micro').textContent = `${prioMicro.toLocaleString()} µLam/CU`;
  $('lbl-jito-usd').textContent = `${fmtUsd((jitoLamports / 1e9) * solPx, 4)}`;

  const feePayer = ($('inp-fee-payer')?.value.trim() || state.walletPubkey || DEFAULT_SIMULATION_PAYER);
  const blockhash = state.network?.blockhash || '11111111111111111111111111111111';
  $('lbl-blockhash').textContent = `Blockhash: ${blockhash.slice(0, 12)}…`;

  if (isValidSolanaPubkey(feePayer)) {
    const built = buildDeltaForgeHedgeTx({
      feePayer,
      recentBlockhash: blockhash,
      priorityFeeMicroLamports: prioMicro,
      perpMarket: `${perp.symbol}-PERP`,
      side: perp.side,
      collateralUsd: perp.collateralUsd,
      leverage: perp.leverage,
      shieldMarketId: hedge.contract.id,
      shieldLabel: hedge.contract.displayLabel,
      shieldSide: hedge.hedgeSide,
      shieldShares: hedge.optimalShares,
      shieldCostUsd: hedge.shieldCostUsd,
      jitoTipLamports: jitoLamports
    });
    state.lastBuiltTx = built;

    const totalFeeUsd = built.feeBreakdown.totalSol * solPx;
    $('lbl-net-fee').textContent = `Fee ${fmtUsd(totalFeeUsd, 4)}`;
    $('wire-byte-badge').textContent = `v0 Wire · ${built.byteLength} bytes · ${built.instructionCount} Ixs`;
    $('wire-summary-box').textContent = [
      `Version:       Solana VersionedTransaction (v0)`,
      `Fee Payer:     ${built.feePayer}`,
      `Blockhash:     ${built.recentBlockhash}`,
      `Accounts (${built.accountKeys.length}):`,
      ...built.accountKeys.map((k, i) => `  [${i}] ${k}`),
      `Instructions (${built.instructionCount}):`,
      `  [0] ComputeBudget::SetComputeUnitLimit (${built.feeBreakdown.computeUnitLimit.toLocaleString()} CU)`,
      `  [1] ComputeBudget::SetComputeUnitPrice (${built.feeBreakdown.priorityFeeMicroLamports.toLocaleString()} µLamports/CU)`,
      `  [2] SPL Memo::AtomicCrossHedgeReceipt (${built.memoText.length} bytes)`,
      `Memo Payload:`,
      built.memoText,
      `Base64 Wire (${built.base64.length} chars):`,
      `${built.base64.slice(0, 140)}…`
    ].join('\n');
  }

  // Update Solana Actions (Blink) Preview
  const origin = window.location.origin && window.location.origin !== 'null'
    ? window.location.origin + window.location.pathname.replace(/\/[^/]*$/, '')
    : 'https://xiaobocai08.github.io/deltaforge-solana';

  const blink = buildSolanaBlinkSpec({
    baseUrl: origin,
    perpMarket: `${perp.symbol}-PERP`,
    side: perp.side,
    collateralUsd: perp.collateralUsd,
    leverage: perp.leverage,
    shieldMarketId: hedge.contract.id,
    shieldLabel: hedge.contract.displayLabel,
    shieldSide: hedge.hedgeSide,
    shieldShares: hedge.optimalShares,
    shieldCostUsd: hedge.shieldCostUsd
  });
  state.lastBlink = blink;

  $('blink-title').textContent = blink.title;
  $('blink-desc').textContent = blink.description;
  $('blink-btn-50').textContent = blink.links.actions[0].label;
  $('blink-btn-100').textContent = blink.links.actions[1].label;
  $('link-dial-to').href = blink.dialToUrl;
}

async function handleSimulateOnMainnet() {
  const btn = $('btn-simulate-tx');
  const badge = $('sim-status-badge');
  const logBox = $('sim-log-box');

  const feePayer = $('inp-fee-payer').value.trim();
  if (!isValidSolanaPubkey(feePayer)) {
    badge.className = 'pill pill-rose';
    badge.textContent = 'Invalid Fee Payer';
    logBox.textContent = 'Error: Fee Payer must be a valid 32-byte Base58 Solana public key.';
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Simulating on Solana Mainnet…';
  badge.className = 'pill pill-amber';
  badge.textContent = 'Calling simulateTransaction RPC…';

  try {
    // Refresh latest blockhash right before building
    const freshNet = await fetchSolanaNetworkState();
    state.network = freshNet;
    renderHeaderTelemetry();
    renderTicketView();

    const sim = await simulateSolanaTransaction(state.lastBuiltTx.base64);
    state.lastSimResult = sim;

    if (sim.ok) {
      badge.className = 'pill pill-mint';
      badge.textContent = `✓ PASSED · ${sim.unitsConsumed.toLocaleString()} CU · Slot ${sim.slot.toLocaleString()}`;
      logBox.textContent = [
        `STATUS:        SIMULATION PASSED (err: null)`,
        `RPC ENDPOINT:  ${sim.rpcEndpoint}`,
        `SOLANA SLOT:   ${sim.slot.toLocaleString()}`,
        `COMPUTE UNITS: ${sim.unitsConsumed.toLocaleString()} / 180,000 CU`,
        `TIMESTAMP:     ${sim.simulatedAt}`,
        `--- ON-CHAIN PROGRAM EXECUTION LOGS ---`,
        ...sim.logs
      ].join('\n');
      showToast(`Mainnet RPC simulation PASSED (${sim.unitsConsumed.toLocaleString()} CU)`);
    } else {
      badge.className = 'pill pill-rose';
      badge.textContent = `Simulation Error: ${JSON.stringify(sim.err)}`;
      logBox.textContent = `RPC returned err: ${JSON.stringify(sim.err)}\n\nLogs:\n${(sim.logs || []).join('\n')}`;
    }
  } catch (err) {
    badge.className = 'pill pill-rose';
    badge.textContent = 'RPC Simulation Failed';
    logBox.textContent = `Error calling Solana Mainnet simulateTransaction:\n${err.message}`;
  } finally {
    btn.disabled = false;
    btn.textContent = '▶ Build & Simulate on Solana Mainnet RPC';
  }
}

// ---- Phantom / Solflare Wallet Adapter ----
function detectSolanaProvider() {
  if (window.phantom?.solana?.isPhantom) return { name: 'Phantom', provider: window.phantom.solana };
  if (window.solflare?.isSolflare) return { name: 'Solflare', provider: window.solflare };
  if (window.solana) return { name: 'Solana Wallet', provider: window.solana };
  return null;
}

async function handleWalletConnect() {
  const btn = $('btn-wallet');
  if (state.walletPubkey) {
    try { await state.walletProvider?.disconnect?.(); } catch {}
    state.walletPubkey = null;
    state.walletProvider = null;
    btn.textContent = 'Connect Phantom / Solflare';
    showToast('Wallet disconnected');
    return;
  }

  const detected = detectSolanaProvider();
  if (!detected) {
    showToast('No Phantom/Solflare extension detected — Mainnet RPC Simulation Mode is active!');
    switchTab('ticket');
    return;
  }

  try {
    const resp = await detected.provider.connect();
    const pubkey = resp?.publicKey?.toString() || detected.provider.publicKey?.toString();
    if (pubkey) {
      state.walletPubkey = pubkey;
      state.walletProvider = detected.provider;
      btn.textContent = `${detected.name}: ${pubkey.slice(0, 4)}…${pubkey.slice(-4)}`;
      $('inp-fee-payer').value = pubkey;
      $('inp-wallet-inspect').value = pubkey;
      renderTicketView();
      showToast(`Connected ${detected.name} (${pubkey.slice(0, 6)}…)`);
    }
  } catch (err) {
    showToast(`Wallet connection cancelled: ${err.message}`);
  }
}

async function handleSignWithWallet() {
  if (!state.walletProvider) {
    await handleWalletConnect();
    if (!state.walletProvider) return;
  }
  if (!state.lastBuiltTx) renderTicketView();
  try {
    if (typeof state.walletProvider.signAndSendTransaction === 'function') {
      const res = await state.walletProvider.signAndSendTransaction(state.lastBuiltTx);
      showToast(`Signed & sent! Sig: ${String(res?.signature || res).slice(0, 16)}…`);
    } else {
      showToast('Wallet does not expose signAndSendTransaction — copy Base64 wire payload instead.');
    }
  } catch (err) {
    showToast(`Wallet signing error: ${err.message}`);
  }
}

// ---- Download Helpers ----
function downloadFile(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function updateFilterChips() {
  document.querySelectorAll('#pred-filter-row .chip').forEach((c) => {
    c.classList.toggle('active', c.dataset.filter === state.predFilter);
  });
}

// ---- Event Wiring ----
function bindEvents() {
  // Nav tabs
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Keyboard shortcuts 1-4
  window.addEventListener('keydown', (e) => {
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
    if (e.key === '1') switchTab('hedger');
    if (e.key === '2') switchTab('scanner');
    if (e.key === '3') switchTab('stress');
    if (e.key === '4') switchTab('ticket');
  });

  // Topbar
  $('btn-refresh').addEventListener('click', syncAllLiveFeeds);
  $('btn-wallet').addEventListener('click', handleWalletConnect);

  // Cross-Hedger controls
  $('inp-market').addEventListener('change', (e) => {
    state.selectedSymbol = e.target.value;
    const best = pickBestContractFor(state.selectedSymbol, state.side);
    if (best) state.selectedContractId = best.id;
    recomputeAndRenderHedger();
  });

  $('btn-side-long').addEventListener('click', () => {
    state.side = 'LONG';
    $('btn-side-long').className = 'seg-btn active-long';
    $('btn-side-short').className = 'seg-btn';
    const best = pickBestContractFor(state.selectedSymbol, state.side);
    if (best) state.selectedContractId = best.id;
    recomputeAndRenderHedger();
  });

  $('btn-side-short').addEventListener('click', () => {
    state.side = 'SHORT';
    $('btn-side-long').className = 'seg-btn';
    $('btn-side-short').className = 'seg-btn active-short';
    const best = pickBestContractFor(state.selectedSymbol, state.side);
    if (best) state.selectedContractId = best.id;
    recomputeAndRenderHedger();
  });

  $('inp-collateral').addEventListener('input', (e) => {
    const val = Number(e.target.value);
    if (val >= 50) {
      state.collateralUsd = val;
      recomputeAndRenderHedger();
    }
  });

  document.querySelectorAll('#collateral-presets .chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const col = Number(btn.dataset.col);
      state.collateralUsd = col;
      $('inp-collateral').value = String(col);
      document.querySelectorAll('#collateral-presets .chip').forEach((c) => c.classList.toggle('active', c === btn));
      recomputeAndRenderHedger();
    });
  });

  $('inp-leverage').addEventListener('input', (e) => {
    state.leverage = Number(e.target.value);
    recomputeAndRenderHedger();
  });

  $('inp-horizon').addEventListener('input', (e) => {
    state.horizonDays = Number(e.target.value);
    recomputeAndRenderHedger();
  });

  $('inp-coverage').addEventListener('input', (e) => {
    state.coverageRatio = Number(e.target.value) / 100;
    recomputeAndRenderHedger();
  });

  $('inp-macro-shock').addEventListener('input', (e) => {
    state.macroShockPct = Number(e.target.value);
    recomputeAndRenderHedger();
  });

  document.querySelectorAll('#pred-filter-row .chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.predFilter = btn.dataset.filter;
      updateFilterChips();
      renderContractList();
    });
  });

  $('btn-send-ticket').addEventListener('click', () => {
    renderTicketView();
    switchTab('ticket');
    handleSimulateOnMainnet();
  });

  $('btn-add-stress-leg').addEventListener('click', () => {
    const h = state.currentHedge;
    const p = state.currentPerp;
    const mkt = state.perps.find((m) => m.symbol === p?.symbol);
    if (!h || !p || !mkt) return;
    state.portfolioLegs.push({
      id: `${p.symbol}-${Date.now()}`,
      symbol: p.symbol,
      side: p.side,
      collateralUsd: p.collateralUsd,
      leverage: p.leverage,
      entryPrice: p.entryPrice,
      mmr: mkt.mmr,
      hourlyBorrowPct: p.side === 'LONG' ? mkt.longBorrowHourlyPct : mkt.shortBorrowHourlyPct,
      hourlyFundingRate: mkt.hourlyFundingRate,
      pythConfBps: mkt.pythConfBps,
      shieldEnabled: true,
      shieldLabel: h.contract.displayLabel,
      shieldShares: h.optimalShares,
      shieldCostUsd: h.shieldCostUsd,
      shieldStrike: h.contract.strike || 0,
      shieldDirection: h.contract.direction || 'down'
    });
    switchTab('stress');
    showToast(`Added ${p.side} ${p.symbol}-PERP + ${h.contract.displayLabel} to Stress Lab`);
  });

  // Stress Lab controls
  $('btn-inspect-wallet').addEventListener('click', handleInspectWallet);
  document.querySelectorAll('.wallet-preset').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('inp-wallet-inspect').value = btn.dataset.wallet;
      handleInspectWallet();
    });
  });

  document.querySelectorAll('.stress-preset').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.stressSpotPct = Number(btn.dataset.spot);
      state.stressPythMult = Number(btn.dataset.pyth);
      state.stressFundMult = Number(btn.dataset.fund);
      $('inp-stress-spot').value = String(state.stressSpotPct);
      $('inp-stress-pyth').value = String(state.stressPythMult);
      $('inp-stress-fund').value = String(state.stressFundMult);
      document.querySelectorAll('.stress-preset').forEach((b) => b.classList.toggle('active', b === btn));
      renderStressLab();
    });
  });

  $('inp-stress-spot').addEventListener('input', (e) => {
    state.stressSpotPct = Number(e.target.value);
    renderStressLab();
  });
  $('inp-stress-pyth').addEventListener('input', (e) => {
    state.stressPythMult = Number(e.target.value);
    renderStressLab();
  });
  $('inp-stress-fund').addEventListener('input', (e) => {
    state.stressFundMult = Number(e.target.value);
    renderStressLab();
  });

  $('btn-reset-portfolio').addEventListener('click', () => {
    buildDefaultStressBook();
    renderStressLab();
    showToast('Reset 3-leg portfolio to live Mainnet prices');
  });

  $('btn-export-csv').addEventListener('click', () => {
    if (!state.lastStressReport) return;
    const csv = buildStressReportCsv(state.lastStressReport);
    downloadFile(`deltaforge-stress-report-${Date.now()}.csv`, csv, 'text/csv;charset=utf-8');
    showToast('Downloaded Stress Lab CSV report');
  });

  // Atomic Ticket controls
  $('inp-priority-tier').addEventListener('change', (e) => {
    state.priorityTier = e.target.value;
    renderTicketView();
  });
  $('inp-jito-tip').addEventListener('change', (e) => {
    state.jitoTipLamports = Number(e.target.value);
    renderTicketView();
  });
  $('inp-slippage').addEventListener('change', (e) => {
    state.slippageBps = Number(e.target.value);
    renderTicketView();
  });
  $('inp-fee-payer').addEventListener('input', () => renderTicketView());

  $('btn-simulate-tx').addEventListener('click', handleSimulateOnMainnet);
  $('btn-sign-wallet').addEventListener('click', handleSignWithWallet);

  $('btn-copy-b64').addEventListener('click', async () => {
    if (!state.lastBuiltTx) renderTicketView();
    try {
      await navigator.clipboard.writeText(state.lastBuiltTx.base64);
      showToast('Copied Solana v0 VersionedTransaction Base64 wire payload');
    } catch {
      showToast('Clipboard unavailable in this context');
    }
  });

  $('btn-copy-blink').addEventListener('click', async () => {
    if (!state.lastBlink) renderTicketView();
    try {
      await navigator.clipboard.writeText(state.lastBlink.blinkUri);
      showToast('Copied Solana Action (Blink) URI');
    } catch {
      showToast('Clipboard unavailable in this context');
    }
  });

  $('blink-btn-50').addEventListener('click', () => {
    state.coverageRatio = 0.50;
    $('inp-coverage').value = '50';
    recomputeAndRenderHedger();
    renderTicketView();
    handleSimulateOnMainnet();
  });
  $('blink-btn-100').addEventListener('click', () => {
    state.coverageRatio = 1.00;
    $('inp-coverage').value = '100';
    recomputeAndRenderHedger();
    renderTicketView();
    handleSimulateOnMainnet();
  });

  $('btn-export-json').addEventListener('click', () => {
    const report = {
      app: 'DELTAFORGE',
      generatedAt: new Date().toISOString(),
      solanaNetwork: state.network,
      activeSources: state.activeSources,
      crossHedge: state.currentHedge ? { ...state.currentHedge, curve: undefined } : null,
      stressLab: state.lastStressReport,
      atomicTransaction: state.lastBuiltTx ? {
        version: state.lastBuiltTx.version,
        feePayer: state.lastBuiltTx.feePayer,
        recentBlockhash: state.lastBuiltTx.recentBlockhash,
        byteLength: state.lastBuiltTx.byteLength,
        feeBreakdown: state.lastBuiltTx.feeBreakdown,
        memoPayload: state.lastBuiltTx.memoPayload,
        base64: state.lastBuiltTx.base64
      } : null,
      mainnetSimulation: state.lastSimResult,
      solanaBlink: state.lastBlink
    };
    downloadFile(`deltaforge-risk-report-${Date.now()}.json`, JSON.stringify(report, null, 2), 'application/json');
    showToast('Downloaded full DeltaForge JSON Risk & Execution Report');
  });

  // Responsive canvas redraw on resize
  window.addEventListener('resize', () => {
    if (state.activeTab === 'hedger' && state.currentHedge) {
      renderPayoffChart($('canvas-payoff'), $('tooltip-payoff'), state.currentHedge);
    } else if (state.activeTab === 'scanner') {
      renderFundingBarChart($('canvas-funding'), state.perps);
    } else if (state.activeTab === 'stress' && state.lastStressReport) {
      renderStressChart($('canvas-stress'), state.lastStressReport);
    }
  });
}

// ---- Boot ----
bindEvents();
syncAllLiveFeeds();
