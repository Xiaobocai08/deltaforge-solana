# DELTAFORGE — Solana Perps × Prediction Market Cross-Hedging & Liquidation Shield Terminal

[![Solana Mainnet](https://img.shields.io/badge/Solana-Mainnet%20Live-14F195?style=flat-square&logo=solana&logoColor=06090F)](https://xiaobocai08.github.io/deltaforge-solana/)
[![Tests](https://img.shields.io/badge/Tests-28%2F28%20Passing-38BDF8?style=flat-square)](#automated-test-suite)
[![Zero Mock Data](https://img.shields.io/badge/Data-100%25%20Live%20On--Chain%20%26%20APIs-9945FF?style=flat-square)](#live-data-architecture)
[![License: MIT](https://img.shields.io/badge/License-MIT-F59E0B?style=flat-square)](./LICENSE)

**Live Interactive Terminal (GitHub Pages):** https://xiaobocai08.github.io/deltaforge-solana/

> **Built 100% fresh during the Solana Perps & Prediction Markets Hackathon (Dec 6–8, 2026).**
> Zero mock data. Zero synthetic prices. Every oracle reading, perp borrow rate, prediction barrier contract, wallet balance, and v0 Solana transaction simulation runs **live against Solana Mainnet**.

---

## Why DELTAFORGE Exists (Real Trader Problem → Solana-Only Solution)

Leveraged perpetual traders on Solana face a structural dilemma during binary catalysts (FOMC decisions, regulatory rulings, air-pocket liquidation cascades):

- **Traditional stop-losses** get wicked out by volatile Pyth/mark air-pockets right before V-shaped rebounds, locking in maximum slippage.
- **Posting extra perp margin** scales at strictly **1.00×** capital efficiency — tying up large USDC balances just to move liquidation a few percent.

**DELTAFORGE** exploits a capability that **only works natively on Solana**: pairing **Jupiter Perps** & sub-second **Pyth On-Chain Pull Oracles (`PriceUpdateV2`)** directly with **Jupiter Prediction Markets** (Solana-settleable USDC binary barriers such as `SOL ↓ $40`, `SOL ↓ $50`, `BTC ↓ $40,000`, `ETH ↓ $1,000`, and `Fed Decision in January`) inside a unified quantitative terminal with 400ms slot finality and atomic **v0 `VersionedTransaction` / Solana Blink** construction.

When a downside prediction barrier trades at `$0.197` (`SOL ↓ $40`), every `$1` of shield pays **`$4.08` net** upon trigger — delivering **4.08× more downside cushion per dollar** than posting extra perp margin, cutting GBM first-passage ruin probability sharply, and preserving linear perp upside minus a fixed known premium.

---

## Product Walkthrough (Verified Live Mainnet Captures)

### 1. Event-Risk Perp × Prediction Cross-Hedger & Payoff Surface
Pairs any leveraged Solana perp leg (`SOL-PERP`, `BTC-PERP`, `ETH-PERP`, `JUP-PERP`, `WIF-PERP`, `JTO-PERP`, `PYTH-PERP`) with 240+ live **Jupiter Prediction Markets** contracts. Computes exact **Binary-Option Delta**, **Optimal Shield Share Count**, **GBM First-Passage Ruin Probability** (before vs. after shield), and renders an interactive crosshair **Payoff Surface** comparing Unhedged Perp vs. Extra Margin Baseline vs. Prediction Shield.

![DeltaForge Cross-Hedger & Payoff Surface](./assets/screenshots/01-cross-hedger.png)

### 2. Real-Time Solana Perps, Pyth On-Chain & Funding Carry Scanner
Streams live **Jupiter Perps JLP** pool utilization, hourly/APR long & short borrow rates, `$215M+` 24h volume, raw binary-decoded **Pyth `PriceUpdateV2`** on-chain prices & ±bps confidence intervals, cross-venue perp funding (`Hyperliquid` + `Binance Futures`), and a live hedgeable prediction barrier discovery board.

![DeltaForge Perps & Funding Scanner](./assets/screenshots/02-perps-scanner.png)

### 3. Interactive Liquidation Cascade & Margin Stress Lab + On-Chain Wallet Inspector
Inspects **any real Solana Mainnet wallet** (live SOL balance, USDC balance via Jupiter Ultra, and live open Jupiter Perps positions via `perps-api.jup.ag/v1/positions`). Simulates **Mild (-5%)**, **Flash Cascade (-15% · 3× Pyth conf · 5× funding)**, **Black Swan (-30% · 8× Pyth conf · 12× funding)**, and **Short Squeeze (+25%)** shocks across multi-leg books, proving exact drawdown rescued and exporting CSV/JSON risk reports.

![DeltaForge Cascade Stress Lab](./assets/screenshots/03-cascade-stress-lab.png)

### 4. Atomic Solana v0 `VersionedTransaction`, Live Mainnet RPC Simulator & Solana Blink
Constructs a genuine binary **Solana v0 `VersionedTransaction`** (`ComputeBudget::SetComputeUnitLimit`, `ComputeBudget::SetComputeUnitPrice` from live `getRecentPrioritizationFees`, and an `SPL Memo` atomic cross-hedge receipt), **executes live `simulateTransaction` on Solana Mainnet RPC** (`err: null`, verified compute units & on-chain program logs), supports **Phantom & Solflare** signing, and generates a shareable **Solana Action (`actions.json` / Blink)** card and Dial.to link.

![DeltaForge Atomic Ticket & Blink](./assets/screenshots/04-atomic-ticket-blink.png)

---

## Live Data Architecture (100% Real Public Endpoints, CORS-Open)

| Layer | Live Mainnet Source | Data Consumed |
| :--- | :--- | :--- |
| **On-Chain Oracles** | Solana Mainnet RPC `getMultipleAccounts` (`rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ`) | Raw binary decode of Pyth `PriceUpdateV2` accounts (`SOL/USD`, `BTC/USD`, `ETH/USD`, `JUP/USD`): price, `±conf` (USD & bps), EMA, `publish_time` |
| **Solana Perps** | `https://perps-api.jup.ag/v1/{pool-info,market-stats,positions}` | Live JLP long/short borrow rates, utilization %, available liquidity, open fees, 24h volume, and wallet open positions |
| **Solana Prediction Markets** | `https://api.jup.ag/prediction/v1/events` *(auto-fallback: Polymarket Gamma API)* | 240+ active Solana-settleable crypto price barriers (`SOL ↓ $40/$50`, `BTC ↓ $40k/$35k`, `ETH ↓ $1,000`) & macro catalysts (`Fed Decision`) with live micro-USDC bid/ask spreads |
| **Cross-Venue Carry** | Hyperliquid `metaAndAssetCtxs`, Binance Futures `premiumIndex`, Jupiter Price v3 | Live hourly/8h funding APR, mark-vs-oracle basis (bps), open interest, 24h notional volume |
| **Solana Execution & Inspection** | `https://solana-rpc.publicnode.com` *(fallback: `api.mainnet-beta.solana.com`)* + `https://lite-api.jup.ag/ultra/v1/balances` | Live slot, latest blockhash, `getRecentPrioritizationFees`, wallet SOL/USDC inspection, and real `simulateTransaction` execution |

---

## Quantitative Engine Highlights (`docs/js/lib/quant.js`)

1. **Pyth-Aware Liquidation Pricing**: Accounts for leverage, maintenance margin ratio (`MMR`), Jupiter Perps JLP hourly borrow accrual, directional funding carry over horizon $T$, and adverse **Pyth oracle confidence haircuts** (`confBps`) to compute exact liquidation and Auto-Deleverage (ADL) warning levels.
2. **Optimal Binary-Barrier Shield Sizing**:
   - Net payout per winning share $= 1 - p_{\text{ask}}$; Shield Capital Efficiency $= \frac{1 - p_{\text{ask}}}{p_{\text{ask}}}$.
   - Optimal share count $N^* = \frac{\alpha \cdot L_{\text{trigger}}}{1 - p_{\text{ask}}}$ for target coverage $\alpha \in [25\%, 110\%]$.
3. **Closed-Form First-Passage Ruin Probability (GBM Reflection Principle)**:
   Computes exact barrier-touch ruin probability over horizon $T$ with realized Parkinson-blended volatility $\sigma$, demonstrating strict dominance of high-convexity binary prediction shields over naive extra-margin posting.

---

## Quickstart (Zero Dependencies — Runs in < 1 Second)

Requires **Node.js ≥ 20** (zero `npm install` needed!).

```bash
git clone https://github.com/Xiaobocai08/deltaforge-solana.git
cd deltaforge-solana

# Start local terminal + Solana Actions (/actions.json & /api/actions/hedge) server
npm start
# → Open http://127.0.0.1:4173
```

### Automated Test Suite

```bash
npm test
```

Runs **28 automated tests** covering:
- Quantitative math invariants (`normalCdf`, GBM first-passage monotonicity, Pyth confidence haircut tightening, ruin-risk dominance, multi-leg cascade rescue, CSV export)
- Pyth `PriceUpdateV2` binary Borsh/DataView decoder (`Full` & `Partial` verification levels)
- Pure-JS Solana Base58, ShortVec, and v0 `VersionedTransaction` wire compilation
- Local Solana Actions (`actions.json` & `/api/actions/hedge`) HTTP contract checks
- **Live Mainnet API & RPC contracts**, including executing a real compiled v0 `VersionedTransaction` via Solana Mainnet `simulateTransaction` (`err: null`, verified compute units & program logs).

### Headless Browser Audit

```bash
python scripts/browser-audit.py
```

Verifies live Mainnet data hydration across all 4 views, on-chain wallet inspection, Black Swan cascade rescue, live Mainnet RPC transaction simulation, and asserts **0 console errors / 0 page errors**.

---

## Project Structure

```text
├── docs/                          # GitHub Pages static deployment root (zero-build ES modules)
│   ├── index.html                 # 4-view institutional terminal UI
│   ├── actions.json               # Solana Actions (Blink) discovery manifest
│   ├── css/terminal.css           # High-density dark quantitative design system
│   └── js/
│       ├── app.js                 # Terminal controller & Phantom/Solflare wallet integration
│       ├── charts.js              # High-DPI Canvas payoff, funding & stress lab charts
│       └── lib/
│           ├── quant.js           # Perp liquidation, binary hedge, GBM first-passage & stress engine
│           ├── pyth.js            # Solana Mainnet Pyth PriceUpdateV2 binary decoder
│           ├── solana-tx.js       # Pure-JS Base58, v0 VersionedTransaction & Solana Blink builder
│           └── feeds.js           # Resilient live multi-source Mainnet & prediction API clients
├── server/index.js                # Zero-dep Node HTTP server + /api/actions/hedge Blink API
├── tests/run-tests.mjs            # 28 unit, math invariant & live Mainnet contract tests
├── scripts/
│   ├── browser-audit.py           # Headless Chrome 0-error audit & 1280x720 screenshot suite
│   └── record-demo.py             # Automated native 1080p interactive demo video recorder
└── assets/screenshots/            # Verified live Mainnet terminal screenshots
```

---

## License

MIT — built with conviction for the Solana ecosystem.
