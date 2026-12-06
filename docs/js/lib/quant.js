/**
 * DELTAFORGE Quantitative Cross-Hedging, Barrier Pricing & Liquidation Stress Engine
 * Pure ES module — zero dependencies, deterministic math invariants.
 */

export const SUPPORTED_PERP_MARKETS = [
  { symbol: 'SOL', perp: 'SOL-PERP', name: 'Solana', mint: 'So11111111111111111111111111111111111111112', jupPerps: true, mmr: 0.012, maxLeverage: 50, baseVol: 0.78 },
  { symbol: 'BTC', perp: 'BTC-PERP', name: 'Bitcoin', mint: '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh', jupPerps: true, mmr: 0.010, maxLeverage: 50, baseVol: 0.58 },
  { symbol: 'ETH', perp: 'ETH-PERP', name: 'Ethereum', mint: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', jupPerps: true, mmr: 0.012, maxLeverage: 50, baseVol: 0.68 },
  { symbol: 'JUP', perp: 'JUP-PERP', name: 'Jupiter', mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', jupPerps: false, mmr: 0.025, maxLeverage: 20, baseVol: 0.95 },
  { symbol: 'WIF', perp: 'WIF-PERP', name: 'dogwifhat', mint: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm', jupPerps: false, mmr: 0.030, maxLeverage: 15, baseVol: 1.15 },
  { symbol: 'JTO', perp: 'JTO-PERP', name: 'Jito', mint: 'jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL', jupPerps: false, mmr: 0.025, maxLeverage: 20, baseVol: 0.92 },
  { symbol: 'PYTH', perp: 'PYTH-PERP', name: 'Pyth Network', mint: 'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3', jupPerps: false, mmr: 0.025, maxLeverage: 20, baseVol: 0.90 }
];

/**
 * High-accuracy standard normal CDF (Abramowitz & Stegun 7.1.26, max error < 1.5e-7)
 */
export function normalCdf(x) {
  if (!Number.isFinite(x)) return x > 0 ? 1 : 0;
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const erf = 1 - (((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t) * Math.exp(-z * z);
  return 0.5 * (1 + sign * erf);
}

/**
 * Exact Black-Scholes / Reflection-Principle First-Passage Barrier Touch Probability
 * Computes P(min_{0<=t<=T} S_t <= B) for down-barrier (B < S0)
 * or P(max_{0<=t<=T} S_t >= B) for up-barrier (B > S0)
 * under zero-drift log-normal GBM (risk-neutral with drift mu = -0.5 * sigma^2).
 */
export function firstPassageTouchProb(spot, barrier, annualVol, days, direction = 'down') {
  if (!(spot > 0) || !(barrier > 0) || !(annualVol > 0) || !(days > 0)) return 0;
  if (direction === 'down' && barrier >= spot) return 1;
  if (direction === 'up' && barrier <= spot) return 1;

  const T = days / 365;
  const sigmaSqrtT = annualVol * Math.sqrt(T);
  if (sigmaSqrtT <= 1e-9) return 0;

  // For GBM d(ln S) = mu dt + sigma dW with risk-neutral drift = 0 (forward = spot),
  // log-drift is m = -0.5 * sigma^2.
  const m = -0.5 * annualVol * annualVol;
  const logRatio = Math.log(barrier / spot);

  if (direction === 'down') {
    // logRatio < 0
    const d1 = (logRatio - m * T) / sigmaSqrtT;
    const d2 = (logRatio + m * T) / sigmaSqrtT;
    const powerTerm = Math.exp((2 * m * logRatio) / (annualVol * annualVol));
    const p = normalCdf(d1) + powerTerm * normalCdf(d2);
    return Math.max(0, Math.min(1, p));
  } else {
    // up barrier: logRatio > 0
    const d1 = (-logRatio + m * T) / sigmaSqrtT;
    const d2 = (-logRatio - m * T) / sigmaSqrtT;
    const powerTerm = Math.exp((2 * m * logRatio) / (annualVol * annualVol));
    const p = normalCdf(d1) + powerTerm * normalCdf(d2);
    return Math.max(0, Math.min(1, p));
  }
}

/**
 * Computes exact Perpetual Futures Position Metrics including:
 * - Open + Borrow/Funding accrual over horizonDays
 * - Pyth Oracle Confidence Haircut (adverse mark shift)
 * - Exact Liquidation Price & Distance (%)
 * - Auto-Deleverage / Margin-Call Warning Price (at 2.5x MMR buffer)
 */
export function computePerpMetrics({
  symbol = 'SOL',
  side = 'LONG',
  entryPrice,
  collateralUsd,
  leverage,
  mmr = 0.012,
  openFeePct = 0.06,
  hourlyBorrowPct = 0.0014,
  hourlyFundingRate = 0, // decimal per hour (+ means longs pay shorts)
  horizonDays = 14,
  pythConfBps = 3.5
}) {
  const dir = side.toUpperCase() === 'SHORT' ? -1 : 1;
  const entry = Math.max(1e-9, Number(entryPrice));
  const collateral = Math.max(1, Number(collateralUsd));
  const lev = Math.max(1, Number(leverage));
  const notional = collateral * lev;
  const sizeBase = notional / entry;

  const openFeeUsd = notional * (openFeePct / 100);
  const hours = Math.max(0, Number(horizonDays)) * 24;
  // Borrow fee on Jupiter Perps is paid by both longs/shorts (JLP pool utilization);
  // Cross-venue funding is directional (+ longs pay, - shorts pay).
  const borrowFeeUsd = notional * (hourlyBorrowPct / 100) * hours;
  const fundingFeeUsd = notional * hourlyFundingRate * hours * dir;
  const totalCarryUsd = openFeeUsd + borrowFeeUsd + fundingFeeUsd;

  // Effective net margin after fees & Pyth confidence adverse haircut
  const pythHaircutUsd = notional * (pythConfBps / 10000);
  const maintMarginUsd = notional * mmr;
  const effectiveMarginUsd = collateral - totalCarryUsd - pythHaircutUsd;

  // PnL(S) = dir * sizeBase * (S - entry)
  // Liquidation occurs when effectiveMarginUsd + PnL(S_liq) <= maintMarginUsd
  // => dir * sizeBase * (S_liq - entry) = maintMarginUsd - effectiveMarginUsd
  // => S_liq = entry + dir * (maintMarginUsd - effectiveMarginUsd) / sizeBase
  const maxLossBeforeLiq = Math.max(0, effectiveMarginUsd - maintMarginUsd);
  const rawLiqPrice = entry - dir * (maxLossBeforeLiq / sizeBase);
  const liqPrice = dir === 1 ? Math.max(0.0001, rawLiqPrice) : Math.max(entry * 1.001, rawLiqPrice);

  // ADL / Margin Warning Price (when remaining equity drops to 2.5x maintenance margin)
  const warnBuffer = Math.max(0, effectiveMarginUsd - maintMarginUsd * 2.5);
  const adlWarningPrice = dir === 1
    ? Math.max(liqPrice, entry - warnBuffer / sizeBase)
    : Math.min(liqPrice, entry + warnBuffer / sizeBase);

  const liqDistancePct = Math.abs(liqPrice - entry) / entry * 100;
  const annualizedBorrowApr = hourlyBorrowPct * 24 * 365;
  const annualizedFundingApr = hourlyFundingRate * 24 * 365 * 100;
  const netCarryAprPct = annualizedBorrowApr + annualizedFundingApr * dir;

  return {
    symbol,
    side: dir === 1 ? 'LONG' : 'SHORT',
    entryPrice: entry,
    collateralUsd: collateral,
    leverage: lev,
    notionalUsd: notional,
    sizeBase,
    mmr,
    openFeeUsd,
    borrowFeeUsd,
    fundingFeeUsd,
    totalCarryUsd,
    pythHaircutUsd,
    maintMarginUsd,
    liqPrice,
    adlWarningPrice,
    liqDistancePct,
    annualizedBorrowApr,
    annualizedFundingApr,
    netCarryAprPct
  };
}

/**
 * Evaluates perp PnL at an arbitrary spot price (accounting for liquidation floor at -collateralUsd)
 */
export function evaluatePerpPnl(perp, spotPrice) {
  const dir = perp.side === 'SHORT' ? -1 : 1;
  const liquidated = dir === 1 ? spotPrice <= perp.liqPrice : spotPrice >= perp.liqPrice;
  if (liquidated) {
    return {
      pnlUsd: -perp.collateralUsd,
      equityUsd: 0,
      liquidated: true,
      roePct: -100
    };
  }
  const rawPnl = dir * perp.sizeBase * (spotPrice - perp.entryPrice) - perp.totalCarryUsd;
  const clampedPnl = Math.max(-perp.collateralUsd, rawPnl);
  const equityUsd = Math.max(0, perp.collateralUsd + clampedPnl);
  return {
    pnlUsd: clampedPnl,
    equityUsd,
    liquidated: equityUsd <= perp.maintMarginUsd,
    roePct: (clampedPnl / perp.collateralUsd) * 100
  };
}

/**
 * Parses live Jupiter Prediction / Polymarket binary contracts into structured hedge descriptors.
 * Detects direct price barriers (e.g. "↓ 50", "↓ 40,000", "↑ 48,000", "above $48,000")
 * vs macro/tail catalysts ("Fed Decision", "Satoshi", "Clarity Act").
 */
export function parsePredictionContract(rawMarket, parentEvent = {}) {
  const eventTitle = parentEvent.title || rawMarket.eventTitle || '';
  const marketTitle = rawMarket.title || rawMarket.question || '';
  const fullText = `${eventTitle} — ${marketTitle}`.trim();

  // Detect underlying asset link
  let asset = 'MACRO';
  if (/solana|\bsol\b/i.test(fullText)) asset = 'SOL';
  else if (/bitcoin|\bbtc\b|satoshi/i.test(fullText)) asset = 'BTC';
  else if (/ethereum|\beth\b/i.test(fullText)) asset = 'ETH';
  else if (/jupiter|\bjup\b/i.test(fullText)) asset = 'JUP';

  // Detect strike price & barrier direction
  let contractType = 'macro_catalyst';
  let strike = null;
  let direction = null; // 'down' | 'up'

  const downMatch = marketTitle.match(/(?:↓|below|under|dip to|hit below)\s*\$?([\d,]+(?:\.\d+)?)/i)
    || fullText.match(/(?:dip to|below|under)\s*\$?([\d,]+(?:\.\d+)?)/i);
  const upMatch = marketTitle.match(/(?:↑|above|over|reach)\s*\$?([\d,]+(?:\.\d+)?)/i)
    || fullText.match(/(?:above|reach)\s*\$?([\d,]+(?:\.\d+)?)/i);

  if (downMatch && asset !== 'MACRO') {
    const val = parseFloat(downMatch[1].replace(/,/g, ''));
    if (Number.isFinite(val) && val > 0) {
      contractType = 'price_barrier';
      direction = 'down';
      strike = val;
    }
  } else if (upMatch && asset !== 'MACRO' && !/satoshi|clarity|fdv|launch/i.test(fullText)) {
    const val = parseFloat(upMatch[1].replace(/,/g, ''));
    if (Number.isFinite(val) && val > 0) {
      contractType = 'price_barrier';
      direction = 'up';
      strike = val;
    }
  }

  // Normalize YES/NO bid-ask prices into [0.001, 0.999] USD
  const buyYes = clampProb(rawMarket.buyYes ?? rawMarket.yesPrice ?? 0.5);
  const sellYes = clampProb(rawMarket.sellYes ?? Math.max(0.001, buyYes - 0.01));
  const buyNo = clampProb(rawMarket.buyNo ?? (1 - sellYes));
  const sellNo = clampProb(rawMarket.sellNo ?? Math.max(0.001, 1 - buyYes));
  const spreadBps = Math.max(0, Math.round((buyYes - sellYes) * 10000));

  // Expiry days
  const nowSec = Date.now() / 1000;
  const closeTimeSec = Number(rawMarket.closeTime || parentEvent.closeTime || (nowSec + 25 * 86400));
  const daysToExpiry = Math.max(0.5, (closeTimeSec - nowSec) / 86400);

  // Default macro shock beta if catalyst contract
  let defaultShockPct = -12;
  if (/hike|increase|recession|satoshi|hormuz/i.test(fullText)) defaultShockPct = -18;
  else if (/cut|clarity|approval|etf/i.test(fullText)) defaultShockPct = +14;

  return {
    id: rawMarket.marketId || rawMarket.id || `MKT-${Math.abs(hashStr(fullText))}`,
    eventId: parentEvent.eventId || rawMarket.eventId || '',
    provider: rawMarket.provider || 'jupiter-prediction',
    category: parentEvent.category || (asset === 'MACRO' ? 'economics' : 'crypto'),
    asset,
    eventTitle,
    marketTitle,
    displayLabel: contractType === 'price_barrier'
      ? `${asset} ${direction === 'down' ? '↓' : '↑'} $${strike.toLocaleString()}`
      : (marketTitle.length > 36 ? `${eventTitle.slice(0, 26)}… (${marketTitle.slice(0, 18)})` : `${eventTitle.slice(0, 28)} · ${marketTitle}`),
    contractType,
    direction,
    strike,
    buyYes,
    sellYes,
    buyNo,
    sellNo,
    midYes: (buyYes + sellYes) / 2,
    spreadBps,
    volumeUsd: Number(rawMarket.volumeUsd || parentEvent.volume24hr || 0),
    closeTime: closeTimeSec,
    daysToExpiry,
    defaultShockPct
  };
}

function clampProb(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0.5;
  return Math.max(0.002, Math.min(0.998, n));
}

function hashStr(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  }
  return h;
}

/**
 * Computes Optimal Prediction-Market Cross-Hedge & Liquidation Shield for a Solana Perp Position!
 *
 * Solves for:
 *  - Recommended prediction side (YES vs NO)
 *  - Binary-option delta (dPayout / dSpot near barrier or event shock)
 *  - Optimal share count N* to neutralize `coverageRatio` (e.g. 80%) of adverse perp loss
 *  - Shield Cost C = N* * p_ask, Shield Payout Multiplier = (1 - p_ask) / p_ask
 *  - Liquidation / Ruin Probability BEFORE vs AFTER shield (GBM reflection-principle)
 *  - Comparison vs naive "Add Extra Perp Margin = C" baseline
 *  - Full interactive payoff curve across spot grid [-45%, +45%]
 */
export function computeCrossHedge({
  perp,
  contract,
  coverageRatio = 0.85,   // 0.25 .. 1.25
  annualVol = 0.78,
  macroShockPct = null,   // override shock for macro catalyst contracts
  hedgeSideOverride = null
}) {
  const isLong = perp.side === 'LONG';
  const S0 = perp.entryPrice;

  // Determine which outcome (YES or NO) protects this perp direction
  let hedgeSide = hedgeSideOverride;
  if (!hedgeSide) {
    if (contract.contractType === 'price_barrier') {
      // LONG perp loses on DOWN move -> hedge with YES on down-barrier, or NO on up-barrier
      // SHORT perp loses on UP move -> hedge with YES on up-barrier, or NO on down-barrier
      if (isLong) {
        hedgeSide = contract.direction === 'down' ? 'YES' : 'NO';
      } else {
        hedgeSide = contract.direction === 'up' ? 'YES' : 'NO';
      }
    } else {
      const shock = macroShockPct !== null ? macroShockPct : contract.defaultShockPct;
      // If event causes negative shock (hurts LONG) -> LONG buys YES, SHORT buys NO
      // If event causes positive shock (hurts SHORT) -> SHORT buys YES, LONG buys NO
      const eventHurtsPosition = (isLong && shock < 0) || (!isLong && shock > 0);
      hedgeSide = eventHurtsPosition ? 'YES' : 'NO';
    }
  }

  const shareAskPrice = hedgeSide === 'YES' ? contract.buyYes : contract.buyNo;
  const shareBidPrice = hedgeSide === 'YES' ? contract.sellYes : contract.sellNo;
  const netProfitPerShare = Math.max(0.01, 1 - shareAskPrice);
  const payoutMultiplier = netProfitPerShare / shareAskPrice; // e.g., p=0.20 => 4.0x net return per $1 risked

  // Determine reference adverse price S_stress where hedge triggers
  let triggerSpot;
  let triggerBasisLabel;
  if (contract.contractType === 'price_barrier' && contract.asset === perp.symbol && contract.strike > 0) {
    triggerSpot = contract.strike;
    triggerBasisLabel = `Barrier Strike $${contract.strike.toLocaleString()}`;
  } else {
    const shockPct = macroShockPct !== null ? macroShockPct : contract.defaultShockPct;
    const effectiveShock = isLong ? -Math.abs(shockPct) : Math.abs(shockPct);
    triggerSpot = Math.max(0.0001, S0 * (1 + effectiveShock / 100));
    triggerBasisLabel = `Catalyst Shock (${effectiveShock > 0 ? '+' : ''}${effectiveShock.toFixed(1)}%)`;
  }

  // Perp PnL loss at the trigger spot (if contract trigger is further than liq, loss = full collateral!)
  const perpAtTrigger = evaluatePerpPnl(perp, triggerSpot);
  const adverseLossUsd = Math.max(
    perp.collateralUsd * 0.25, // ensure sensible floor if strike is slightly above entry
    Math.min(perp.collateralUsd, Math.abs(Math.min(0, perpAtTrigger.pnlUsd)))
  );

  // Optimal share count N* so net payout on shield trigger offsets coverageRatio * adverseLossUsd
  // Net shield profit when triggered = N * (1 - p_ask)
  const targetOffsetUsd = adverseLossUsd * coverageRatio;
  const optimalShares = Math.max(1, Math.round(targetOffsetUsd / netProfitPerShare));
  const shieldCostUsd = optimalShares * shareAskPrice;
  const grossPayoutIfTriggeredUsd = optimalShares * 1.0;
  const netShieldProfitIfTriggeredUsd = optimalShares * netProfitPerShare;

  // Binary-Option Delta (local sensitivity around trigger zone, smoothed by 1-sigma barrier band)
  const dSpot = Math.max(1e-6, S0 * 0.01);
  const horizonDays = Math.min(30, Math.max(1, contract.daysToExpiry));
  let binaryDeltaPerShare;
  if (contract.contractType === 'price_barrier' && contract.asset === perp.symbol && contract.strike > 0) {
    const pUp = firstPassageTouchProb(S0 + dSpot, contract.strike, annualVol, horizonDays, contract.direction);
    const pDn = firstPassageTouchProb(S0 - dSpot, contract.strike, annualVol, horizonDays, contract.direction);
    const yesDelta = (pUp - pDn) / (2 * dSpot);
    binaryDeltaPerShare = hedgeSide === 'YES' ? yesDelta : -yesDelta;
  } else {
    // Event-conditional jump delta: d(Payoff)/dS approximated as 1 / |triggerSpot - S0|
    const sign = isLong ? -1 : 1;
    binaryDeltaPerShare = sign / Math.max(S0 * 0.05, Math.abs(triggerSpot - S0));
  }

  const perpDelta = isLong ? perp.sizeBase : -perp.sizeBase;
  const shieldDollarDelta = optimalShares * binaryDeltaPerShare * S0;
  const perpDollarDelta = perpDelta * S0;
  const netDeltaReductionPct = Math.min(98, Math.max(0, (Math.abs(shieldDollarDelta) / Math.max(1, Math.abs(perpDollarDelta))) * 100));

  // First-Passage Ruin / Liquidation Probability BEFORE vs AFTER Shield
  const unhedgedDir = isLong ? 'down' : 'up';
  const unhedgedLiqProb = firstPassageTouchProb(S0, perp.liqPrice, annualVol, horizonDays, unhedgedDir);

  // If the shield triggers BEFORE or AT liquidation (or adds netShieldProfitIfTriggeredUsd back into collateral),
  // compute the shielded effective liquidation / ruin barrier!
  const shieldTriggersBeforeLiq =
    contract.contractType !== 'price_barrier' ||
    contract.asset !== perp.symbol ||
    (isLong && contract.direction === 'down' && contract.strike >= perp.liqPrice * 0.92) ||
    (!isLong && contract.direction === 'up' && contract.strike <= perp.liqPrice * 1.08);

  const effectiveShieldCushionUsd = shieldTriggersBeforeLiq
    ? netShieldProfitIfTriggeredUsd
    : netShieldProfitIfTriggeredUsd * 0.55;

  // Compute effective shielded ruin price (where combined Perp + Shield net equity reaches 0)
  const totalCapitalAtRisk = perp.collateralUsd + shieldCostUsd;
  const extraMarginLiqPrice = isLong
    ? Math.max(0.0001, perp.liqPrice - shieldCostUsd / perp.sizeBase)
    : perp.liqPrice + shieldCostUsd / perp.sizeBase;

  const shieldedRuinPrice = isLong
    ? Math.max(0.0001, perp.liqPrice - effectiveShieldCushionUsd / perp.sizeBase)
    : perp.liqPrice + effectiveShieldCushionUsd / perp.sizeBase;

  const extraMarginLiqProb = firstPassageTouchProb(S0, extraMarginLiqPrice, annualVol, horizonDays, unhedgedDir);
  const shieldedRuinProb = firstPassageTouchProb(S0, shieldedRuinPrice, annualVol, horizonDays, unhedgedDir);

  // Breakeven spot price (including shield cost)
  const breakevenSpot = isLong
    ? S0 + (perp.totalCarryUsd + shieldCostUsd) / perp.sizeBase
    : Math.max(0.0001, S0 - (perp.totalCarryUsd + shieldCostUsd) / perp.sizeBase);

  // Generate 73-point payoff curve across [-45%, +45%] around entry spot
  const curve = [];
  const steps = 72;
  for (let i = 0; i <= steps; i++) {
    const pct = -0.45 + (0.90 * i) / steps;
    const spot = Math.max(0.0001, S0 * (1 + pct));
    const uEval = evaluatePerpPnl(perp, spot);

    // Shield payoff at spot:
    // For direct price barrier on same asset -> step payout when barrier crossed (YES wins on cross; NO wins otherwise)
    // For macro catalyst -> smooth probabilistic expectation across shock region
    let shieldNetPnl;
    if (contract.contractType === 'price_barrier' && contract.asset === perp.symbol && contract.strike > 0) {
      const crossed = contract.direction === 'down' ? spot <= contract.strike : spot >= contract.strike;
      const shieldWins = hedgeSide === 'YES' ? crossed : !crossed;
      shieldNetPnl = shieldWins ? netShieldProfitIfTriggeredUsd : -shieldCostUsd;
    } else {
      // Logistic transition centered at triggerSpot reflecting event-realization conditional probability
      const width = Math.max(S0 * 0.035, Math.abs(triggerSpot - S0) * 0.35);
      const signedDist = isLong ? (triggerSpot - spot) / width : (spot - triggerSpot) / width;
      const condProb = 1 / (1 + Math.exp(-signedDist));
      shieldNetPnl = condProb * grossPayoutIfTriggeredUsd - shieldCostUsd;
    }

    // Extra-margin baseline (what if user posted shieldCostUsd directly as perp margin instead?)
    const extraPerp = {
      ...perp,
      collateralUsd: perp.collateralUsd + shieldCostUsd,
      liqPrice: extraMarginLiqPrice
    };
    const mEval = evaluatePerpPnl(extraPerp, spot);

    curve.push({
      spot,
      pctChange: pct * 100,
      unhedgedPnl: uEval.pnlUsd,
      shieldPnl: shieldNetPnl,
      hedgedPnl: uEval.pnlUsd + shieldNetPnl,
      extraMarginPnl: mEval.pnlUsd,
      liquidatedUnhedged: uEval.liquidated
    });
  }

  return {
    perp,
    contract,
    hedgeSide,
    shareAskPrice,
    shareBidPrice,
    payoutMultiplier,
    coverageRatio,
    triggerSpot,
    triggerBasisLabel,
    adverseLossUsd,
    optimalShares,
    shieldCostUsd,
    shieldCostPctOfCollateral: (shieldCostUsd / perp.collateralUsd) * 100,
    grossPayoutIfTriggeredUsd,
    netShieldProfitIfTriggeredUsd,
    binaryDeltaPerShare,
    perpDollarDelta,
    shieldDollarDelta,
    netDeltaReductionPct,
    totalCapitalAtRisk,
    breakevenSpot,
    extraMarginLiqPrice,
    shieldedRuinPrice,
    unhedgedLiqProbPct: unhedgedLiqProb * 100,
    extraMarginLiqProbPct: extraMarginLiqProb * 100,
    shieldedRuinProbPct: shieldedRuinProb * 100,
    ruinRiskReductionPct: unhedgedLiqProb > 0 ? ((unhedgedLiqProb - shieldedRuinProb) / unhedgedLiqProb) * 100 : 0,
    capitalEfficiencyRatio: payoutMultiplier,
    horizonDays,
    curve
  };
}

/**
 * Multi-Leg Liquidation Cascade & Margin Stress Lab Simulator
 */
export function runPortfolioStressLab({
  legs,
  spotShockPct = -15,        // e.g. -5, -15, -30, +25
  pythConfMultiplier = 3,    // 1x..10x oracle confidence widening
  fundingShockMultiplier = 5 // 1x..15x hourly funding spike
}) {
  const results = legs.map((leg) => {
    const shockedSpot = Math.max(0.0001, leg.entryPrice * (1 + spotShockPct / 100));
    const shockedPythConfBps = (leg.pythConfBps || 3.5) * pythConfMultiplier;
    const shockedHourlyFunding = (leg.hourlyFundingRate || 0.00001) * fundingShockMultiplier;
    const stressedPerp = computePerpMetrics({
      symbol: leg.symbol,
      side: leg.side,
      entryPrice: leg.entryPrice,
      collateralUsd: leg.collateralUsd,
      leverage: leg.leverage,
      mmr: leg.mmr ?? 0.012,
      openFeePct: leg.openFeePct ?? 0.06,
      hourlyBorrowPct: (leg.hourlyBorrowPct ?? 0.0014) * Math.max(1, fundingShockMultiplier * 0.5),
      hourlyFundingRate: shockedHourlyFunding,
      horizonDays: leg.horizonDays ?? 7,
      pythConfBps: shockedPythConfBps
    });

    const evalRes = evaluatePerpPnl(stressedPerp, shockedSpot);

    // Shield recovery if attached
    let shieldRecoveryUsd = 0;
    let shieldCostUsd = Number(leg.shieldCostUsd || 0);
    if (leg.shieldShares > 0 && leg.shieldStrike > 0) {
      const triggered = leg.shieldDirection === 'up'
        ? shockedSpot >= leg.shieldStrike
        : shockedSpot <= leg.shieldStrike;
      shieldRecoveryUsd = triggered ? (leg.shieldShares - shieldCostUsd) : -shieldCostUsd;
    } else if (leg.shieldShares > 0) {
      // Macro / directional shield: triggers on large adverse move >= 10%
      const adverse = (leg.side === 'LONG' && spotShockPct <= -10) || (leg.side === 'SHORT' && spotShockPct >= 10);
      shieldRecoveryUsd = adverse ? (leg.shieldShares - shieldCostUsd) : -shieldCostUsd;
    }

    const netPnlWithShield = evalRes.pnlUsd + shieldRecoveryUsd;
    const netEquityWithShield = Math.max(0, leg.collateralUsd + netPnlWithShield);
    const dir = leg.side === 'SHORT' ? -1 : 1;
    const distToLiqPct = dir === 1
      ? ((shockedSpot - stressedPerp.liqPrice) / shockedSpot) * 100
      : ((stressedPerp.liqPrice - shockedSpot) / shockedSpot) * 100;

    let status = 'SAFE';
    if (evalRes.liquidated && netEquityWithShield <= stressedPerp.maintMarginUsd) status = 'LIQUIDATED';
    else if (evalRes.liquidated && netEquityWithShield > stressedPerp.maintMarginUsd) status = 'SHIELD_RESCUED';
    else if (distToLiqPct < 5) status = 'ADL_WARNING';

    return {
      ...leg,
      shockedSpot,
      stressedLiqPrice: stressedPerp.liqPrice,
      adlWarningPrice: stressedPerp.adlWarningPrice,
      unhedgedPnlUsd: evalRes.pnlUsd,
      shieldNetPnlUsd: shieldRecoveryUsd,
      netPnlWithShield,
      unhedgedEquityUsd: evalRes.equityUsd,
      netEquityWithShield,
      distToLiqPct,
      liquidatedUnhedged: evalRes.liquidated,
      status
    };
  });

  const totalCollateral = results.reduce((s, r) => s + r.collateralUsd, 0);
  const totalNotional = results.reduce((s, r) => s + r.collateralUsd * r.leverage, 0);
  const totalUnhedgedPnl = results.reduce((s, r) => s + r.unhedgedPnlUsd, 0);
  const totalHedgedPnl = results.reduce((s, r) => s + r.netPnlWithShield, 0);
  const totalShieldOffset = results.reduce((s, r) => s + r.shieldNetPnlUsd, 0);
  const liquidatedUnhedgedCount = results.filter((r) => r.liquidatedUnhedged).length;
  const rescuedByShieldCount = results.filter((r) => r.status === 'SHIELD_RESCUED').length;
  const survivingHedgedCount = results.filter((r) => r.status !== 'LIQUIDATED').length;

  return {
    scenario: { spotShockPct, pythConfMultiplier, fundingShockMultiplier },
    legs: results,
    summary: {
      totalCollateral,
      totalNotional,
      totalUnhedgedPnl,
      totalHedgedPnl,
      totalShieldOffset,
      unhedgedEquity: Math.max(0, totalCollateral + totalUnhedgedPnl),
      hedgedEquity: Math.max(0, totalCollateral + totalHedgedPnl),
      savedDrawdownUsd: totalHedgedPnl - totalUnhedgedPnl,
      liquidatedUnhedgedCount,
      rescuedByShieldCount,
      survivingHedgedCount,
      legCount: results.length
    }
  };
}

/**
 * Generates CSV string for downloadable Stress Lab & Risk Report
 */
export function buildStressReportCsv(stressReport) {
  const headers = [
    'Symbol', 'Side', 'Collateral_USD', 'Leverage', 'Entry_USD', 'Shocked_Spot_USD',
    'Stressed_Liq_USD', 'ADL_Warn_USD', 'Unhedged_PnL_USD', 'Shield_Net_USD',
    'Hedged_PnL_USD', 'Dist_To_Liq_Pct', 'Status'
  ];
  const rows = stressReport.legs.map((r) => [
    r.symbol,
    r.side,
    r.collateralUsd.toFixed(2),
    r.leverage.toFixed(1),
    r.entryPrice.toFixed(4),
    r.shockedSpot.toFixed(4),
    r.stressedLiqPrice.toFixed(4),
    r.adlWarningPrice.toFixed(4),
    r.unhedgedPnlUsd.toFixed(2),
    r.shieldNetPnlUsd.toFixed(2),
    r.netPnlWithShield.toFixed(2),
    r.distToLiqPct.toFixed(2),
    r.status
  ].join(','));
  return [headers.join(','), ...rows].join('\n');
}
