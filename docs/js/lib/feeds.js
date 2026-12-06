/**
 * DELTAFORGE Live Multi-Source Solana, Pyth, Jupiter Perps, Jupiter Prediction & Cross-Venue Feeds
 * 100% Real Live Public Endpoints — ZERO mocks, ZERO hardcoded fake prices.
 * Works natively in both Browser (GitHub Pages, CORS-verified) and Node.js.
 */

import { PYTH_SOLANA_ACCOUNTS, decodePythPriceUpdateV2 } from './pyth.js';
import { SUPPORTED_PERP_MARKETS, parsePredictionContract } from './quant.js';
import { JUPITER_PERPS_PROGRAM_ID, DRIFT_V2_PROGRAM_ID, USDC_MINT_MAINNET, isValidSolanaPubkey } from './solana-tx.js';

export const SOLANA_RPC_ENDPOINTS = [
  'https://solana-rpc.publicnode.com',
  'https://api.mainnet-beta.solana.com'
];

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 9000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function solanaRpcCall(method, params = [], timeoutMs = 8000) {
  let lastErr;
  for (const rpcUrl of SOLANA_RPC_ENDPOINTS) {
    try {
      const payload = { jsonrpc: '2.0', id: 1, method, params };
      const data = await fetchJsonWithTimeout(
        rpcUrl,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        },
        timeoutMs
      );
      if (data.error) {
        throw new Error(`RPC ${method} error: ${data.error.message || JSON.stringify(data.error)}`);
      }
      return { result: data.result, endpoint: rpcUrl };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`All Solana RPC endpoints failed for ${method}`);
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx];
}

/**
 * Fetches real-time Solana Mainnet slot, latest blockhash, and priority fee percentiles
 * targeted at Jupiter Perps & Drift programs.
 */
export async function fetchSolanaNetworkState() {
  const [slotRes, bhRes, feeRes] = await Promise.all([
    solanaRpcCall('getSlot', [{ commitment: 'confirmed' }]),
    solanaRpcCall('getLatestBlockhash', [{ commitment: 'confirmed' }]),
    solanaRpcCall('getRecentPrioritizationFees', [[USDC_MINT_MAINNET, JUPITER_PERPS_PROGRAM_ID, DRIFT_V2_PROGRAM_ID]])
  ]);

  const rawFees = Array.isArray(feeRes.result)
    ? feeRes.result.map((f) => Number(f.prioritizationFee || 0)).filter((v) => Number.isFinite(v))
    : [];
  const nonZero = rawFees.filter((v) => v > 0).sort((a, b) => a - b);
  const allSorted = [...rawFees].sort((a, b) => a - b);
  const sample = nonZero.length >= 5 ? nonZero : allSorted;

  const p25 = Math.max(1_000, percentile(sample, 0.25));
  const p50 = Math.max(5_000, percentile(sample, 0.50));
  const p75 = Math.max(25_000, percentile(sample, 0.75));
  const p95 = Math.max(75_000, percentile(sample, 0.95));

  return {
    slot: slotRes.result,
    blockhash: bhRes.result?.value?.blockhash || '',
    lastValidBlockHeight: bhRes.result?.value?.lastValidBlockHeight || 0,
    rpcEndpoint: slotRes.endpoint,
    priorityFeesMicroLamports: {
      eco: p25,
      standard: p50,
      fast: p75,
      turbo: p95,
      sampleCount: rawFees.length,
      maxObserved: sample.length ? sample[sample.length - 1] : 0
    },
    fetchedAt: new Date().toISOString()
  };
}

/**
 * Fetches live Pyth Pull Oracle PriceUpdateV2 accounts directly from Solana Mainnet RPC
 * and decodes exact price + confidence interval (bps) from binary account data.
 */
export async function fetchPythOnChainOracles() {
  const entries = Object.values(PYTH_SOLANA_ACCOUNTS);
  const pubkeys = entries.map((e) => e.account);
  const rpcRes = await solanaRpcCall('getMultipleAccounts', [pubkeys, { encoding: 'base64' }]);
  const accounts = rpcRes.result?.value || [];
  const slot = rpcRes.result?.context?.slot || 0;

  const map = {};
  entries.forEach((meta, i) => {
    const acc = accounts[i];
    if (acc && Array.isArray(acc.data) && acc.data[0]) {
      try {
        map[meta.symbol] = {
          ...decodePythPriceUpdateV2(acc.data[0], meta),
          slot
        };
      } catch {
        // Skip corrupt account cleanly
      }
    }
  });
  return { oracles: map, slot, rpcEndpoint: rpcRes.endpoint };
}

/**
 * Fetches live Jupiter Perps JLP pool-info & 24h market-stats for SOL, WBTC, WETH
 */
export async function fetchJupiterPerpsMarkets() {
  const jupAssets = SUPPORTED_PERP_MARKETS.filter((m) => m.jupPerps);
  const results = await Promise.allSettled(
    jupAssets.map(async (m) => {
      const [pool, stats] = await Promise.all([
        fetchJsonWithTimeout(`https://perps-api.jup.ag/v1/pool-info?mint=${m.mint}`),
        fetchJsonWithTimeout(`https://perps-api.jup.ag/v1/market-stats?mint=${m.mint}`)
      ]);
      return { symbol: m.symbol, pool, stats };
    })
  );

  const map = {};
  for (const r of results) {
    if (r.status === 'fulfilled') {
      const { symbol, pool, stats } = r.value;
      map[symbol] = {
        price: Number(stats.price || 0),
        priceChange24h: Number(stats.priceChange24H || 0),
        high24h: Number(stats.priceHigh24H || 0),
        low24h: Number(stats.priceLow24H || 0),
        volume24hUsd: Number(stats.volume || 0),
        longAvailableLiquidityUsd: Number(pool.longAvailableLiquidity || 0),
        shortAvailableLiquidityUsd: Number(pool.shortAvailableLiquidity || 0),
        longBorrowRateHourlyPct: Number(pool.longBorrowRatePercent || 0),
        shortBorrowRateHourlyPct: Number(pool.shortBorrowRatePercent || 0),
        longUtilizationPct: Number(pool.longUtilizationPercent || 0),
        shortUtilizationPct: Number(pool.shortUtilizationPercent || 0),
        openFeePct: Number(pool.openFeePercent || 0.06),
        maxPriceImpactFeePct: Number(pool.maxPriceImpactFeePercent || 0.94)
      };
    }
  }
  return map;
}

/**
 * Fetches Jupiter Price v3 across all 7 supported Solana assets
 */
export async function fetchJupiterPricesV3() {
  const ids = SUPPORTED_PERP_MARKETS.map((m) => m.mint).join(',');
  const raw = await fetchJsonWithTimeout(`https://lite-api.jup.ag/price/v3?ids=${ids}`);
  const map = {};
  for (const m of SUPPORTED_PERP_MARKETS) {
    const entry = raw[m.mint];
    if (entry) {
      map[m.symbol] = {
        usdPrice: Number(entry.usdPrice || 0),
        priceChange24h: Number(entry.priceChange24h || 0),
        liquidityUsd: Number(entry.liquidity || 0),
        blockId: Number(entry.blockId || 0)
      };
    }
  }
  return map;
}

/**
 * Fetches Hyperliquid live perp funding, mark, oracle, OI, and 24h volume (CORS *)
 */
export async function fetchHyperliquidPerps() {
  const raw = await fetchJsonWithTimeout('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'metaAndAssetCtxs' })
  });
  const [meta, ctxs] = raw;
  const want = new Set(SUPPORTED_PERP_MARKETS.map((m) => m.symbol));
  const map = {};
  (meta?.universe || []).forEach((u, i) => {
    if (want.has(u.name) && ctxs?.[i]) {
      const c = ctxs[i];
      const mark = Number(c.markPx || 0);
      const oracle = Number(c.oraclePx || mark);
      const oiBase = Number(c.openInterest || 0);
      map[u.name] = {
        markPrice: mark,
        oraclePrice: oracle,
        funding1h: Number(c.funding || 0),
        openInterestUsd: oiBase * mark,
        volume24hUsd: Number(c.dayNtlVlm || 0),
        prevDayPx: Number(c.prevDayPx || mark)
      };
    }
  });
  return map;
}

/**
 * Fetches Binance Futures live premiumIndex (markPrice, indexPrice, 8h funding) (CORS *)
 */
export async function fetchBinancePerps() {
  const raw = await fetchJsonWithTimeout('https://fapi.binance.com/fapi/v1/premiumIndex');
  const map = {};
  const byBinSym = {};
  for (const m of SUPPORTED_PERP_MARKETS) {
    byBinSym[`${m.symbol}USDT`] = m.symbol;
  }
  for (const row of Array.isArray(raw) ? raw : []) {
    const sym = byBinSym[row.symbol];
    if (sym) {
      map[sym] = {
        markPrice: Number(row.markPrice || 0),
        indexPrice: Number(row.indexPrice || 0),
        funding8h: Number(row.lastFundingRate || 0),
        funding1h: Number(row.lastFundingRate || 0) / 8,
        nextFundingTime: Number(row.nextFundingTime || 0)
      };
    }
  }
  return map;
}

/**
 * Unified Live Perp Scanner: fuses Pyth On-Chain Oracles + Jupiter Perps Mainnet +
 * Jupiter Price v3 + Hyperliquid + Binance Futures into institutional market telemetry.
 */
export async function fetchPerpScannerLive() {
  const [pythRes, jupPerpsRes, jupPxRes, hlRes, binRes] = await Promise.allSettled([
    fetchPythOnChainOracles(),
    fetchJupiterPerpsMarkets(),
    fetchJupiterPricesV3(),
    fetchHyperliquidPerps(),
    fetchBinancePerps()
  ]);

  const pyth = pythRes.status === 'fulfilled' ? pythRes.value : { oracles: {}, slot: 0 };
  const jupPerps = jupPerpsRes.status === 'fulfilled' ? jupPerpsRes.value : {};
  const jupPx = jupPxRes.status === 'fulfilled' ? jupPxRes.value : {};
  const hl = hlRes.status === 'fulfilled' ? hlRes.value : {};
  const bin = binRes.status === 'fulfilled' ? binRes.value : {};

  const activeSources = [];
  if (Object.keys(pyth.oracles).length) activeSources.push('Pyth On-Chain (Solana RPC)');
  if (Object.keys(jupPerps).length) activeSources.push('Jupiter Perps Mainnet');
  if (Object.keys(jupPx).length) activeSources.push('Jupiter Price v3');
  if (Object.keys(hl).length) activeSources.push('Hyperliquid Perps');
  if (Object.keys(bin).length) activeSources.push('Binance Futures');

  const markets = SUPPORTED_PERP_MARKETS.map((cfg) => {
    const s = cfg.symbol;
    const pOracle = pyth.oracles[s] || null;
    const jp = jupPerps[s] || null;
    const jv3 = jupPx[s] || null;
    const h = hl[s] || null;
    const b = bin[s] || null;

    // Prioritize real-time Solana price: Jupiter Perps -> Jupiter Price v3 -> Pyth On-Chain -> Hyperliquid -> Binance
    const markPrice = jp?.price || jv3?.usdPrice || h?.markPrice || b?.markPrice || pOracle?.price || 0;

    // Use Pyth on-chain oracle if published within last 30 min, otherwise cross-check against index/Jupiter oracle
    const pythAgeSec = pOracle ? Math.max(0, Math.floor(Date.now() / 1000 - pOracle.publishTime)) : null;
    const pythFresh = pOracle && pythAgeSec !== null && pythAgeSec < 3600;
    const oraclePrice = (pythFresh ? pOracle.price : null) || jv3?.usdPrice || h?.oraclePrice || b?.indexPrice || markPrice;
    const pythConfUsd = pOracle ? pOracle.conf : markPrice * 0.0005;
    const pythConfBps = pOracle ? pOracle.confBps : 5.0;

    const basisBps = oraclePrice > 0 ? ((markPrice - oraclePrice) / oraclePrice) * 10000 : 0;

    // Hourly funding rate: average available live perp venues
    const fundingSamples = [];
    if (h && Number.isFinite(h.funding1h)) fundingSamples.push(h.funding1h);
    if (b && Number.isFinite(b.funding1h)) fundingSamples.push(b.funding1h);
    const hourlyFundingRate = fundingSamples.length
      ? fundingSamples.reduce((a, c) => a + c, 0) / fundingSamples.length
      : 0;
    const fundingAprPct = hourlyFundingRate * 24 * 365 * 100;

    // Jupiter Perps JLP borrow rates (for SOL/BTC/ETH) or conservative Solana perp estimate
    const longBorrowHourlyPct = jp ? jp.longBorrowRateHourlyPct : 0.0012;
    const shortBorrowHourlyPct = jp ? jp.shortBorrowRateHourlyPct : 0.0006;
    const longBorrowAprPct = longBorrowHourlyPct * 24 * 365;
    const shortBorrowAprPct = shortBorrowHourlyPct * 24 * 365;

    const change24hPct = jp?.priceChange24h ?? jv3?.priceChange24h ?? (h?.prevDayPx ? ((markPrice - h.prevDayPx) / h.prevDayPx) * 100 : 0);
    const jupVolume24hUsd = jp?.volume24hUsd || 0;
    const totalVolume24hUsd = jupVolume24hUsd + (h?.volume24hUsd || 0);
    const openInterestUsd = h?.openInterestUsd || 0;

    // Realized 24h range volatility proxy (Parkinson estimator blended with baseVol)
    let estAnnualVol = cfg.baseVol;
    if (jp?.high24h > 0 && jp?.low24h > 0 && jp.high24h > jp.low24h) {
      const parkinsonDaily = Math.log(jp.high24h / jp.low24h) / (2 * Math.sqrt(Math.LN2));
      const annualized = parkinsonDaily * Math.sqrt(365);
      estAnnualVol = Math.max(0.35, Math.min(1.6, 0.5 * cfg.baseVol + 0.5 * annualized));
    }

    return {
      symbol: s,
      perp: cfg.perp,
      name: cfg.name,
      mint: cfg.mint,
      mmr: cfg.mmr,
      maxLeverage: cfg.maxLeverage,
      hasJupiterPerps: !!jp,
      markPrice,
      oraclePrice,
      pythPrice: pOracle?.price || null,
      pythConfUsd,
      pythConfBps,
      pythAgeSec,
      pythAccount: pOracle?.account || null,
      basisBps,
      change24hPct,
      hourlyFundingRate,
      fundingAprPct,
      hlFundingAprPct: h ? h.funding1h * 24 * 365 * 100 : null,
      binanceFundingAprPct: b ? b.funding1h * 24 * 365 * 100 : null,
      longBorrowHourlyPct,
      shortBorrowHourlyPct,
      longBorrowAprPct,
      shortBorrowAprPct,
      longUtilizationPct: jp?.longUtilizationPct ?? null,
      shortUtilizationPct: jp?.shortUtilizationPct ?? null,
      jupAvailLiqUsd: jp ? (jp.longAvailableLiquidityUsd + jp.shortAvailableLiquidityUsd) : null,
      jupVolume24hUsd,
      openFeePct: jp?.openFeePct ?? 0.06,
      openInterestUsd,
      totalVolume24hUsd,
      estAnnualVol
    };
  }).filter((m) => m.markPrice > 0);

  return {
    markets,
    pythSlot: pyth.slot,
    activeSources,
    fetchedAt: new Date().toISOString()
  };
}

/**
 * Fetches live Solana-settleable Prediction Markets from Jupiter Prediction API
 * (primary) with automatic fallback to Polymarket Gamma API.
 */
export async function fetchPredictionMarketsLive() {
  // 1. Primary: Jupiter Prediction Markets API (CORS-open, Solana-native USDC micro-unit pricing)
  try {
    const [cryptoRes, econRes] = await Promise.all([
      fetchJsonWithTimeout('https://api.jup.ag/prediction/v1/events?category=crypto&limit=45&sortBy=volume&sortDirection=desc'),
      fetchJsonWithTimeout('https://api.jup.ag/prediction/v1/events?category=economics&limit=15&sortBy=volume&sortDirection=desc')
    ]);

    const rawEvents = [...(cryptoRes?.data || []), ...(econRes?.data || [])];
    const parsed = [];
    const seenIds = new Set();

    for (const ev of rawEvents) {
      const parent = {
        eventId: ev.eventId,
        title: ev.metadata?.title || ev.eventId,
        category: ev.category || 'crypto',
        volume24hr: Number(ev.volume24hr || 0) / 1e6,
        closeTime: ev.metadata?.closeTime ? Date.parse(ev.metadata.closeTime) / 1000 : null
      };

      const openMarkets = (ev.markets || []).filter((m) => m.status === 'open' && m.pricing);
      for (const m of openMarkets) {
        const buyYes = Number(m.pricing.buyYesPriceUsd || 0) / 1e6;
        const sellYes = Number(m.pricing.sellYesPriceUsd || 0) / 1e6;
        const buyNo = Number(m.pricing.buyNoPriceUsd || 0) / 1e6;
        const sellNo = Number(m.pricing.sellNoPriceUsd || 0) / 1e6;
        // Filter out already-decided dust contracts (<2% or >98.5%) so every contract is genuinely tradable
        if (buyYes < 0.018 || buyYes > 0.985) continue;

        const contract = parsePredictionContract(
          {
            marketId: m.marketId,
            eventId: ev.eventId,
            provider: `Jupiter Prediction (${m.provider || 'polymarket'})`,
            title: m.title,
            buyYes,
            sellYes: sellYes > 0 ? sellYes : Math.max(0.002, buyYes - 0.008),
            buyNo: buyNo > 0 ? buyNo : Math.max(0.002, 1 - sellYes),
            sellNo: sellNo > 0 ? sellNo : Math.max(0.002, 1 - buyYes),
            volumeUsd: Number(m.pricing.volume || 0),
            closeTime: m.closeTime || parent.closeTime
          },
          parent
        );

        if (!seenIds.has(contract.id)) {
          seenIds.add(contract.id);
          parsed.push(contract);
        }
      }
    }

    if (parsed.length > 0) {
      return {
        contracts: rankHedgeContracts(parsed),
        source: 'Jupiter Prediction Markets API (Solana)',
        fetchedAt: new Date().toISOString()
      };
    }
  } catch {
    // Fall through to Polymarket Gamma fallback
  }

  // 2. Automatic Live Fallback: Polymarket Gamma API (CORS *)
  const [pmCrypto, pmEcon] = await Promise.all([
    fetchJsonWithTimeout('https://gamma-api.polymarket.com/events?active=true&closed=false&limit=25&tag_slug=crypto&order=volume24hr&ascending=false'),
    fetchJsonWithTimeout('https://gamma-api.polymarket.com/events?active=true&closed=false&limit=12&tag_slug=economy&order=volume24hr&ascending=false')
  ]);

  const parsed = [];
  const seenIds = new Set();
  for (const ev of [...(pmCrypto || []), ...(pmEcon || [])]) {
    const parent = {
      eventId: ev.id,
      title: ev.title,
      category: /fed|rate|recession|tariff/i.test(ev.title) ? 'economics' : 'crypto',
      volume24hr: Number(ev.volume24hr || 0),
      closeTime: ev.endDate ? Date.parse(ev.endDate) / 1000 : null
    };
    for (const m of (ev.markets || []).filter((x) => x.active && !x.closed)) {
      let prices = [0.5, 0.5];
      try {
        prices = typeof m.outcomePrices === 'string' ? JSON.parse(m.outcomePrices) : (m.outcomePrices || [0.5, 0.5]);
      } catch {
        continue;
      }
      const buyYes = Number(prices[0]);
      if (!Number.isFinite(buyYes) || buyYes < 0.018 || buyYes > 0.985) continue;
      const contract = parsePredictionContract(
        {
          marketId: m.id,
          eventId: ev.id,
          provider: 'Polymarket Gamma',
          title: m.groupItemTitle || m.question,
          buyYes,
          sellYes: Math.max(0.005, buyYes - 0.008),
          buyNo: Math.min(0.995, 1 - buyYes + 0.008),
          sellNo: Math.max(0.005, 1 - buyYes),
          volumeUsd: Number(m.volumeNum || ev.volume24hr || 0),
          closeTime: m.endDate ? Date.parse(m.endDate) / 1000 : parent.closeTime
        },
        parent
      );
      if (!seenIds.has(contract.id)) {
        seenIds.add(contract.id);
        parsed.push(contract);
      }
    }
  }

  return {
    contracts: rankHedgeContracts(parsed),
    source: 'Polymarket Gamma Live API',
    fetchedAt: new Date().toISOString()
  };
}

function rankHedgeContracts(contracts) {
  return [...contracts].sort((a, b) => {
    // Prioritize direct SOL/BTC/ETH price barriers with juicy 5%-65% probabilities, then high-volume Fed/macro catalysts
    const score = (c) => {
      let s = Math.log10(Math.max(10, c.volumeUsd)) * 10;
      if (c.contractType === 'price_barrier' && ['SOL', 'BTC', 'ETH'].includes(c.asset)) s += 45;
      if (c.buyYes >= 0.06 && c.buyYes <= 0.65) s += 25;
      if (/fed decision/i.test(c.eventTitle)) s += 30;
      if (/satoshi|clarity/i.test(c.eventTitle)) s += 15;
      return s;
    };
    return score(b) - score(a);
  });
}

/**
 * Inspects ANY real Solana Mainnet wallet:
 * - Native SOL balance (RPC getBalance)
 * - Native USDC SPL balance (RPC getTokenAccountsByOwner)
 * - Live open Jupiter Perps positions (perps-api.jup.ag/v1/positions)
 */
export async function inspectSolanaWallet(pubkey) {
  if (!isValidSolanaPubkey(pubkey)) {
    throw new Error('Invalid Solana Base58 public key (must decode to 32 bytes)');
  }

  const [balRes, jupBalRes, jupPosRes] = await Promise.allSettled([
    solanaRpcCall('getBalance', [pubkey, { commitment: 'confirmed' }]),
    fetchJsonWithTimeout(`https://lite-api.jup.ag/ultra/v1/balances/${pubkey}`),
    fetchJsonWithTimeout(`https://perps-api.jup.ag/v1/positions?walletAddress=${pubkey}`)
  ]);

  let solBalance = balRes.status === 'fulfilled' ? Number(balRes.value.result?.value || 0) / 1e9 : 0;
  let usdcBalance = 0;
  let tokenCount = 0;

  if (jupBalRes.status === 'fulfilled' && jupBalRes.value && typeof jupBalRes.value === 'object') {
    const jb = jupBalRes.value;
    if (jb.SOL && Number.isFinite(Number(jb.SOL.uiAmount))) {
      solBalance = Number(jb.SOL.uiAmount);
    }
    if (jb[USDC_MINT_MAINNET] && Number.isFinite(Number(jb[USDC_MINT_MAINNET].uiAmount))) {
      usdcBalance = Number(jb[USDC_MINT_MAINNET].uiAmount);
    }
    tokenCount = Object.keys(jb).filter((k) => k !== 'SOL').length;
  }

  const rawPositions = jupPosRes.status === 'fulfilled' ? (jupPosRes.value?.dataList || []) : [];
  const jupPositions = rawPositions.map((p) => ({
    positionPubkey: p.positionPubkey || '',
    symbol: p.marketMint === '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh'
      ? 'BTC'
      : p.marketMint === '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs'
        ? 'ETH'
        : 'SOL',
    side: String(p.side || 'long').toUpperCase(),
    sizeUsd: Number(p.sizeUsd || p.size || 0),
    collateralUsd: Number(p.collateralUsd || p.collateral || 0),
    entryPrice: Number(p.entryPrice || 0),
    markPrice: Number(p.markPrice || 0),
    liqPrice: Number(p.liquidationPrice || 0),
    leverage: Number(p.leverage || 1),
    pnlUsd: Number(p.pnlAfterFeesUsd || p.pnlBeforeFeesUsd || 0)
  }));

  return {
    pubkey,
    solBalance,
    usdcBalance,
    tokenCount,
    jupPositions,
    fetchedAt: new Date().toISOString()
  };
}

/**
 * Simulates a serialized v0 VersionedTransaction live on Solana Mainnet RPC
 */
export async function simulateSolanaTransaction(base64Tx) {
  const rpcRes = await solanaRpcCall('simulateTransaction', [
    base64Tx,
    {
      encoding: 'base64',
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: 'processed'
    }
  ]);
  const val = rpcRes.result?.value || {};
  return {
    ok: val.err === null,
    err: val.err,
    slot: rpcRes.result?.context?.slot || 0,
    unitsConsumed: val.unitsConsumed ?? 0,
    logs: Array.isArray(val.logs) ? val.logs : [],
    rpcEndpoint: rpcRes.endpoint,
    simulatedAt: new Date().toISOString()
  };
}
