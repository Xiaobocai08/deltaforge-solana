/**
 * DELTAFORGE Comprehensive Automated Test Suite (28 Tests)
 * Covers: Quant math invariants, Pyth PriceUpdateV2 binary decoding, Solana v0 wire serialization,
 * Solana Actions (Blink) server endpoints, and Live Mainnet API + simulateTransaction contracts.
 */

import assert from 'node:assert/strict';
import {
  normalCdf,
  firstPassageTouchProb,
  computePerpMetrics,
  evaluatePerpPnl,
  parsePredictionContract,
  computeCrossHedge,
  runPortfolioStressLab,
  buildStressReportCsv
} from '../docs/js/lib/quant.js';
import {
  PYTH_SOLANA_ACCOUNTS,
  decodePythPriceUpdateV2
} from '../docs/js/lib/pyth.js';
import {
  base58Decode,
  base58Encode,
  isValidSolanaPubkey,
  encodeShortVec,
  buildVersionedTransactionV0,
  buildDeltaForgeHedgeTx,
  buildSolanaBlinkSpec,
  makeComputeUnitLimitIx,
  makeMemoIx,
  COMPUTE_BUDGET_PROGRAM_ID,
  MEMO_PROGRAM_ID,
  DEFAULT_SIMULATION_PAYER
} from '../docs/js/lib/solana-tx.js';
import {
  fetchSolanaNetworkState,
  fetchPythOnChainOracles,
  fetchPerpScannerLive,
  fetchPredictionMarketsLive,
  simulateSolanaTransaction
} from '../docs/js/lib/feeds.js';
import { createServer } from '../server/index.js';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// ============================================================================
// 1. QUANTITATIVE & MATH INVARIANT TESTS (10)
// ============================================================================
test('01. normalCdf accuracy & symmetry', () => {
  assert.ok(Math.abs(normalCdf(0) - 0.5) < 1e-6);
  assert.ok(Math.abs(normalCdf(1.959964) - 0.975) < 1e-4);
  assert.ok(Math.abs(normalCdf(-1.959964) - 0.025) < 1e-4);
  assert.ok(Math.abs(normalCdf(1.2) + normalCdf(-1.2) - 1) < 1e-6);
});

test('02. firstPassageTouchProb boundary & monotonicity invariants', () => {
  assert.equal(firstPassageTouchProb(100, 100, 0.8, 14, 'down'), 1);
  assert.equal(firstPassageTouchProb(100, 105, 0.8, 14, 'down'), 1);
  assert.equal(firstPassageTouchProb(100, 95, 0.8, 14, 'up'), 1);

  const pClose = firstPassageTouchProb(100, 90, 0.8, 14, 'down');
  const pFar = firstPassageTouchProb(100, 70, 0.8, 14, 'down');
  assert.ok(pClose > pFar && pFar > 0 && pClose < 1, `Expected 0 < ${pFar} < ${pClose} < 1`);

  const pLowVol = firstPassageTouchProb(100, 80, 0.4, 14, 'down');
  const pHighVol = firstPassageTouchProb(100, 80, 1.0, 14, 'down');
  assert.ok(pHighVol > pLowVol, 'Higher volatility must increase barrier touch probability');

  const pShort = firstPassageTouchProb(100, 80, 0.8, 3, 'down');
  const pLong = firstPassageTouchProb(100, 80, 0.8, 30, 'down');
  assert.ok(pLong > pShort, 'Longer horizon must increase barrier touch probability');
});

test('03. computePerpMetrics LONG/SHORT direction & leverage monotonicity', () => {
  const long5x = computePerpMetrics({ symbol: 'SOL', side: 'LONG', entryPrice: 100, collateralUsd: 2000, leverage: 5 });
  const long10x = computePerpMetrics({ symbol: 'SOL', side: 'LONG', entryPrice: 100, collateralUsd: 2000, leverage: 10 });
  const short5x = computePerpMetrics({ symbol: 'SOL', side: 'SHORT', entryPrice: 100, collateralUsd: 2000, leverage: 5 });

  assert.ok(long5x.liqPrice < 100 && long5x.liqPrice > 75);
  assert.ok(long10x.liqPrice > long5x.liqPrice, 'Higher leverage LONG must have closer liquidation price');
  assert.ok(short5x.liqPrice > 100 && short5x.liqPrice < 125);
  assert.ok(long5x.adlWarningPrice > long5x.liqPrice && long5x.adlWarningPrice < 100);
});

test('04. computePerpMetrics Pyth oracle confidence haircut tightens liq buffer', () => {
  const tightConf = computePerpMetrics({ symbol: 'SOL', side: 'LONG', entryPrice: 100, collateralUsd: 2000, leverage: 5, pythConfBps: 2 });
  const wideConf = computePerpMetrics({ symbol: 'SOL', side: 'LONG', entryPrice: 100, collateralUsd: 2000, leverage: 5, pythConfBps: 80 });
  assert.ok(wideConf.liqPrice > tightConf.liqPrice, 'Wider Pyth confidence interval must tighten liquidation margin');
});

test('05. evaluatePerpPnl caps loss at collateral on liquidation', () => {
  const perp = computePerpMetrics({ symbol: 'SOL', side: 'LONG', entryPrice: 100, collateralUsd: 2000, leverage: 5 });
  const crashed = evaluatePerpPnl(perp, 50);
  assert.equal(crashed.liquidated, true);
  assert.equal(crashed.pnlUsd, -2000);
  assert.equal(crashed.equityUsd, 0);

  const rallied = evaluatePerpPnl(perp, 120);
  assert.equal(rallied.liquidated, false);
  assert.ok(rallied.pnlUsd > 1800 && rallied.pnlUsd < 2000);
});

test('06. parsePredictionContract classifies price barriers and macro catalysts', () => {
  const solDown = parsePredictionContract(
    { marketId: 'POLY-1', title: '↓ 50', buyYes: 0.44, sellYes: 0.43, buyNo: 0.57, sellNo: 0.56, volumeUsd: 900000 },
    { eventId: 'E1', title: 'What price will Solana hit in 2026?', category: 'crypto' }
  );
  assert.equal(solDown.asset, 'SOL');
  assert.equal(solDown.contractType, 'price_barrier');
  assert.equal(solDown.direction, 'down');
  assert.equal(solDown.strike, 50);

  const btcUp = parsePredictionContract(
    { marketId: 'POLY-2', title: '↑ 48,000', buyYes: 0.52, sellYes: 0.50, buyNo: 0.50, sellNo: 0.48, volumeUsd: 500000 },
    { eventId: 'E2', title: 'What price will Bitcoin hit this week?', category: 'crypto' }
  );
  assert.equal(btcUp.asset, 'BTC');
  assert.equal(btcUp.contractType, 'price_barrier');
  assert.equal(btcUp.direction, 'up');
  assert.equal(btcUp.strike, 48000);

  const fed = parsePredictionContract(
    { marketId: 'POLY-3', title: '25 bps increase', buyYes: 0.54, sellYes: 0.53, buyNo: 0.47, sellNo: 0.46, volumeUsd: 1200000 },
    { eventId: 'E3', title: 'Fed Decision in January?', category: 'economics' }
  );
  assert.equal(fed.asset, 'MACRO');
  assert.equal(fed.contractType, 'macro_catalyst');
});

test('07. computeCrossHedge sizing, payout multiplier & ruin-risk dominance over extra margin', () => {
  const perp = computePerpMetrics({ symbol: 'SOL', side: 'LONG', entryPrice: 62, collateralUsd: 2000, leverage: 5 });
  const contract = parsePredictionContract(
    { marketId: 'POLY-SOL50', title: '↓ 50', buyYes: 0.25, sellYes: 0.24, buyNo: 0.76, sellNo: 0.75, volumeUsd: 1000000 },
    { eventId: 'E-SOL', title: 'What price will Solana hit in 2026?', category: 'crypto' }
  );
  const hedge = computeCrossHedge({ perp, contract, coverageRatio: 0.85, annualVol: 0.8 });

  assert.equal(hedge.hedgeSide, 'YES');
  assert.ok(Math.abs(hedge.payoutMultiplier - 3.0) < 1e-6);
  assert.ok(Math.abs(hedge.netShieldProfitIfTriggeredUsd - hedge.optimalShares * 0.75) < 1e-6);
  assert.ok(hedge.shieldedRuinPrice < hedge.extraMarginLiqPrice, 'Prediction shield must push ruin floor lower than naive extra margin');
  assert.ok(hedge.shieldedRuinProbPct < hedge.extraMarginLiqProbPct);
  assert.ok(hedge.extraMarginLiqProbPct < hedge.unhedgedLiqProbPct);
});

test('08. computeCrossHedge payoff curve grid completeness & barrier step', () => {
  const perp = computePerpMetrics({ symbol: 'BTC', side: 'LONG', entryPrice: 46500, collateralUsd: 5000, leverage: 6 });
  const contract = parsePredictionContract(
    { marketId: 'POLY-BTC40', title: '↓ 40,000', buyYes: 0.35, sellYes: 0.34, buyNo: 0.66, sellNo: 0.65, volumeUsd: 3000000 },
    { eventId: 'E-BTC', title: 'What price will Bitcoin hit in 2026?', category: 'crypto' }
  );
  const hedge = computeCrossHedge({ perp, contract, coverageRatio: 0.8 });
  assert.equal(hedge.curve.length, 73);
  for (let i = 1; i < hedge.curve.length; i++) {
    assert.ok(hedge.curve[i].spot > hedge.curve[i - 1].spot, 'Spot grid must be strictly increasing');
  }
  const crashPt = hedge.curve[0];
  assert.ok(crashPt.hedgedPnl > crashPt.unhedgedPnl, 'At -45% crash, shielded PnL must outperform unhedged liquidation');
});

test('09. runPortfolioStressLab rescues liquidated positions under -20% flash cascade', () => {
  const report = runPortfolioStressLab({
    legs: [
      {
        symbol: 'SOL', side: 'LONG', collateralUsd: 2000, leverage: 6, entryPrice: 62,
        mmr: 0.012, shieldShares: 2400, shieldCostUsd: 480, shieldStrike: 52, shieldDirection: 'down'
      }
    ],
    spotShockPct: -20,
    pythConfMultiplier: 4,
    fundingShockMultiplier: 6
  });
  assert.equal(report.summary.liquidatedUnhedgedCount, 1);
  assert.equal(report.summary.rescuedByShieldCount, 1);
  assert.equal(report.legs[0].status, 'SHIELD_RESCUED');
  assert.ok(report.summary.savedDrawdownUsd > 1500);
});

test('10. buildStressReportCsv formats valid CSV headers and rows', () => {
  const report = runPortfolioStressLab({
    legs: [
      { symbol: 'SOL', side: 'LONG', collateralUsd: 2000, leverage: 5, entryPrice: 60 },
      { symbol: 'BTC', side: 'SHORT', collateralUsd: 3000, leverage: 4, entryPrice: 46000 }
    ],
    spotShockPct: -10
  });
  const csv = buildStressReportCsv(report);
  const lines = csv.trim().split('\n');
  assert.equal(lines.length, 3);
  assert.ok(lines[0].startsWith('Symbol,Side,Collateral_USD'));
  assert.ok(lines[1].startsWith('SOL,LONG,'));
  assert.ok(lines[2].startsWith('BTC,SHORT,'));
});

// ============================================================================
// 2. PYTH ON-CHAIN PRICEUPDATEV2 DECODER TESTS (4)
// ============================================================================
function buildMockPythV2Buffer({ vl = 1, price = 6175000000n, conf = 2100000n, expo = -8, pubTime = 1796570000n }) {
  const off = vl === 1 ? 41 : 42;
  const buf = new Uint8Array(off + 84 + 9);
  const view = new DataView(buf.buffer);
  buf[40] = vl;
  for (let i = 0; i < 32; i++) buf[off + i] = i + 1;
  view.setBigInt64(off + 32, price, true);
  view.setBigUint64(off + 40, conf, true);
  view.setInt32(off + 48, expo, true);
  view.setBigInt64(off + 52, pubTime, true);
  view.setBigInt64(off + 60, pubTime - 1n, true);
  view.setBigInt64(off + 68, price, true);
  view.setBigUint64(off + 76, conf, true);
  return buf;
}

test('11. decodePythPriceUpdateV2 decodes Full verification (vl=1) accurately', () => {
  const buf = buildMockPythV2Buffer({ vl: 1, price: 6175000000n, conf: 2100000n, expo: -8 });
  const dec = decodePythPriceUpdateV2(buf, { symbol: 'SOL', account: PYTH_SOLANA_ACCOUNTS.SOL.account });
  assert.equal(dec.verificationLevel, 'Full');
  assert.ok(Math.abs(dec.price - 61.75) < 1e-8);
  assert.ok(Math.abs(dec.conf - 0.021) < 1e-8);
  assert.ok(Math.abs(dec.confBps - (0.021 / 61.75) * 10000) < 1e-4);
});

test('12. decodePythPriceUpdateV2 decodes Partial verification (vl=0) accurately', () => {
  const buf = buildMockPythV2Buffer({ vl: 0, price: 4650000000000n, conf: 1500000000n, expo: -8 });
  const dec = decodePythPriceUpdateV2(buf, { symbol: 'BTC' });
  assert.equal(dec.verificationLevel, 'Partial');
  assert.ok(Math.abs(dec.price - 46500) < 1e-6);
});

test('13. decodePythPriceUpdateV2 rejects malformed/truncated buffers', () => {
  assert.throws(() => decodePythPriceUpdateV2(new Uint8Array(20)), /Invalid Pyth/);
});

test('14. PYTH_SOLANA_ACCOUNTS contains valid 32-byte Solana pubkeys', () => {
  for (const [sym, info] of Object.entries(PYTH_SOLANA_ACCOUNTS)) {
    assert.ok(isValidSolanaPubkey(info.account), `Invalid Pyth pubkey for ${sym}`);
    assert.equal(info.feedId.length, 64);
  }
});

// ============================================================================
// 3. SOLANA WIRE SERIALIZER & BLINK TESTS (6)
// ============================================================================
test('15. Base58 roundtrip encode/decode including SystemProgram all-zeros', () => {
  const sysProg = '11111111111111111111111111111111';
  const decoded = base58Decode(sysProg);
  assert.equal(decoded.length, 32);
  assert.ok(decoded.every((b) => b === 0));
  assert.equal(base58Encode(decoded), sysProg);

  const sample = base58Decode(MEMO_PROGRAM_ID);
  assert.equal(sample.length, 32);
  assert.equal(base58Encode(sample), MEMO_PROGRAM_ID);
});

test('16. isValidSolanaPubkey validates real vs malformed addresses', () => {
  assert.equal(isValidSolanaPubkey(DEFAULT_SIMULATION_PAYER), true);
  assert.equal(isValidSolanaPubkey(COMPUTE_BUDGET_PROGRAM_ID), true);
  assert.equal(isValidSolanaPubkey('not-a-valid-key!'), false);
  assert.equal(isValidSolanaPubkey('12345'), false);
});

test('17. encodeShortVec matches Solana compact-u16 wire format', () => {
  assert.deepEqual(Array.from(encodeShortVec(0)), [0x00]);
  assert.deepEqual(Array.from(encodeShortVec(127)), [0x7f]);
  assert.deepEqual(Array.from(encodeShortVec(128)), [0x80, 0x01]);
  assert.deepEqual(Array.from(encodeShortVec(16384)), [0x80, 0x80, 0x01]);
});

test('18. buildVersionedTransactionV0 emits canonical v0 wire structure', () => {
  const tx = buildVersionedTransactionV0({
    feePayer: DEFAULT_SIMULATION_PAYER,
    recentBlockhash: '4WJn3quZ3u7W11111111111111111111111111111111',
    instructions: [
      makeComputeUnitLimitIx(180000),
      makeMemoIx('deltaforge-test', DEFAULT_SIMULATION_PAYER)
    ]
  });
  assert.equal(tx.version, 0);
  assert.equal(tx.accountKeys[0], DEFAULT_SIMULATION_PAYER);
  assert.equal(tx.messageBytes[0], 0x80, 'VersionedMessage v0 must start with 0x80');
  assert.equal(tx.rawBytes[0], 1, '1 required signature');
  assert.equal(tx.rawBytes[65], 0x80, 'v0 prefix immediately follows 1-byte count + 64-byte sig');
  assert.deepEqual(tx.serialize(), tx.rawBytes);
});

test('19. buildDeltaForgeHedgeTx embeds parseable JSON receipt & fee math', () => {
  const tx = buildDeltaForgeHedgeTx({
    feePayer: DEFAULT_SIMULATION_PAYER,
    recentBlockhash: '4WJn3quZ3u7W11111111111111111111111111111111',
    priorityFeeMicroLamports: 25000,
    perpMarket: 'SOL-PERP',
    side: 'LONG',
    collateralUsd: 2000,
    leverage: 5,
    shieldMarketId: 'POLY-701579',
    shieldLabel: 'SOL ↓ $40',
    shieldSide: 'YES',
    shieldShares: 2100,
    shieldCostUsd: 420,
    jitoTipLamports: 10000
  });
  const parsed = JSON.parse(tx.memoText);
  assert.equal(parsed.app, 'DELTAFORGE');
  assert.equal(parsed.perp.mkt, 'SOL-PERP');
  assert.equal(parsed.shield.qty, 2100);
  assert.equal(tx.instructionCount, 3);
  assert.ok(tx.feeBreakdown.totalLamports > 15000);
});

test('20. buildSolanaBlinkSpec produces valid Actions spec & Dial.to link', () => {
  const blink = buildSolanaBlinkSpec({
    baseUrl: 'https://xiaobocai08.github.io/deltaforge-solana',
    perpMarket: 'SOL-PERP',
    side: 'LONG',
    collateralUsd: 2000,
    leverage: 5,
    shieldMarketId: 'POLY-701579',
    shieldLabel: 'SOL ↓ $40',
    shieldSide: 'YES',
    shieldShares: 2100,
    shieldCostUsd: 420
  });
  assert.equal(blink.type, 'action');
  assert.ok(blink.blinkUri.startsWith('solana-action:https://'));
  assert.ok(blink.dialToUrl.includes('dial.to'));
  assert.equal(blink.links.actions.length, 2);
});

// ============================================================================
// 4. LOCAL SERVER & SOLANA ACTIONS ENDPOINT TESTS (3)
// ============================================================================
let server;
let baseUrl;

test('21. Local Server GET /api/health returns 200 OK', async () => {
  server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;

  const res = await fetch(`${baseUrl}/api/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.app, 'DELTAFORGE');
});

test('22. Local Server GET /actions.json serves Solana Blink manifest + CORS', async () => {
  const res = await fetch(`${baseUrl}/actions.json`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const body = await res.json();
  assert.ok(Array.isArray(body.rules) && body.rules.length >= 1);
});

test('23. Local Server GET /api/actions/hedge returns Solana Action spec headers', async () => {
  const res = await fetch(`${baseUrl}/api/actions/hedge?perp=SOL-PERP&side=LONG&collateral=2000&leverage=5`);
  assert.equal(res.status, 200);
  assert.ok(res.headers.get('x-action-version'));
  assert.ok(res.headers.get('x-blockchain-ids')?.includes('solana:'));
  const body = await res.json();
  assert.equal(body.type, 'action');
  assert.ok(body.title.includes('SOL-PERP'));
});

// ============================================================================
// 5. LIVE SOLANA MAINNET & API CONTRACT TESTS (5)
// ============================================================================
let liveNet;

test('24. LIVE Solana Mainnet RPC getSlot + getLatestBlockhash + priority fees', async () => {
  liveNet = await fetchSolanaNetworkState();
  assert.ok(liveNet.slot > 400_000_000, `Expected Mainnet slot > 400M, got ${liveNet.slot}`);
  assert.ok(isValidSolanaPubkey(liveNet.blockhash), 'Invalid live blockhash');
  assert.ok(liveNet.priorityFeesMicroLamports.fast >= 1000);
});

test('25. LIVE Pyth On-Chain PriceUpdateV2 binary decode via Solana Mainnet RPC', async () => {
  const res = await fetchPythOnChainOracles();
  assert.ok(res.oracles.SOL && res.oracles.SOL.price > 5, 'SOL Pyth price missing');
  assert.ok(res.oracles.BTC && res.oracles.BTC.price > 10000, 'BTC Pyth price missing');
  assert.ok(res.oracles.ETH && res.oracles.ETH.price > 500, 'ETH Pyth price missing');
  assert.ok(res.oracles.SOL.conf > 0 && res.oracles.SOL.confBps < 500);
});

test('26. LIVE Perp Scanner fuses Jupiter Perps + Pyth + Cross-Venue Funding', async () => {
  const scan = await fetchPerpScannerLive();
  assert.ok(scan.markets.length >= 5, `Expected >=5 live perp markets, got ${scan.markets.length}`);
  const sol = scan.markets.find((m) => m.symbol === 'SOL');
  assert.ok(sol && sol.markPrice > 5 && sol.hasJupiterPerps);
  assert.ok(sol.jupVolume24hUsd > 1_000_000, 'Expected live Jupiter Perps SOL 24h volume > $1M');
});

test('27. LIVE Jupiter Prediction Markets returns active barriers & catalysts', async () => {
  const pred = await fetchPredictionMarketsLive();
  assert.ok(pred.contracts.length >= 20, `Expected >=20 live prediction contracts, got ${pred.contracts.length}`);
  const hasBarrier = pred.contracts.some((c) => c.contractType === 'price_barrier' && ['SOL', 'BTC', 'ETH'].includes(c.asset));
  assert.ok(hasBarrier, 'Expected live SOL/BTC/ETH price barrier contracts');
});

test('28. LIVE Solana Mainnet simulateTransaction executes compiled v0 tx with err=null', async () => {
  const tx = buildDeltaForgeHedgeTx({
    feePayer: DEFAULT_SIMULATION_PAYER,
    recentBlockhash: liveNet.blockhash,
    priorityFeeMicroLamports: liveNet.priorityFeesMicroLamports.fast,
    perpMarket: 'SOL-PERP',
    side: 'LONG',
    collateralUsd: 2000,
    leverage: 5,
    shieldMarketId: 'POLY-701579',
    shieldLabel: 'SOL ↓ $40',
    shieldSide: 'YES',
    shieldShares: 2100,
    shieldCostUsd: 420
  });
  const sim = await simulateSolanaTransaction(tx.base64);
  assert.equal(sim.ok, true, `Expected Mainnet simulation pass, got err=${JSON.stringify(sim.err)}`);
  assert.equal(sim.err, null);
  assert.ok(sim.unitsConsumed > 0, 'Expected non-zero compute units consumed');
  assert.ok(sim.logs.some((l) => l.includes('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr success')));
});

// ============================================================================
// Runner
// ============================================================================
let passed = 0;
let failed = 0;
const t0 = Date.now();

console.log(`\n=== DELTAFORGE Automated Test Suite (${tests.length} tests) ===\n`);

for (const t of tests) {
  try {
    await t.fn();
    passed++;
    console.log(`  PASS  ${t.name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${t.name}\n        ${err.stack || err.message}`);
  }
}

if (server) {
  await new Promise((resolve) => server.close(resolve));
}

const ms = Date.now() - t0;
console.log(`\nResult: ${passed}/${tests.length} passed, ${failed} failed (${ms}ms)\n`);
process.exit(failed > 0 ? 1 : 0);
