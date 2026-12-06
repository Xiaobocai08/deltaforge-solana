/**
 * DELTAFORGE High-DPI Quantitative Canvas Charts
 * 1. Interactive Perp vs Prediction-Shield Payoff Curve (with crosshair tooltip & barrier/liq markers)
 * 2. Cross-Venue Funding APR vs Jupiter Perps Borrow Rate Chart
 * 3. Portfolio Cascade Stress Lab Unhedged vs Shielded Comparison Chart
 */

function setupCanvas(canvas) {
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(320, Math.floor(rect.width));
  const h = Math.max(180, Math.floor(rect.height));
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

function fmtUsdShort(v) {
  const abs = Math.abs(v);
  const sign = v < 0 ? '-' : v > 0 ? '+' : '';
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}k`;
  return `${sign}$${abs.toFixed(0)}`;
}

function fmtPrice(p) {
  if (p >= 1000) return `$${Math.round(p).toLocaleString()}`;
  if (p >= 1) return `$${p.toFixed(2)}`;
  return `$${p.toFixed(4)}`;
}

/**
 * Renders the interactive Payoff Curve & binds hover crosshair tooltips.
 */
export function renderPayoffChart(canvas, tooltipEl, hedge, hoverIndex = null) {
  if (!canvas || !hedge || !hedge.curve?.length) return;
  const { ctx, w, h } = setupCanvas(canvas);
  const pad = { top: 26, right: 20, bottom: 38, left: 66 };
  const plotW = w - pad.left - pad.right;
  const plotH = h - pad.top - pad.bottom;

  ctx.clearRect(0, 0, w, h);

  const curve = hedge.curve;
  const minSpot = curve[0].spot;
  const maxSpot = curve[curve.length - 1].spot;

  let minPnl = Infinity;
  let maxPnl = -Infinity;
  for (const pt of curve) {
    minPnl = Math.min(minPnl, pt.unhedgedPnl, pt.hedgedPnl, pt.extraMarginPnl);
    maxPnl = Math.max(maxPnl, pt.unhedgedPnl, pt.hedgedPnl, pt.extraMarginPnl);
  }
  const spanY = Math.max(100, maxPnl - minPnl);
  minPnl -= spanY * 0.12;
  maxPnl += spanY * 0.12;

  const xOf = (spot) => pad.left + ((spot - minSpot) / (maxSpot - minSpot)) * plotW;
  const yOf = (pnl) => pad.top + (1 - (pnl - minPnl) / (maxPnl - minPnl)) * plotH;

  // Grid lines (horizontal)
  ctx.font = '11px "JetBrains Mono", monospace';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  const yTicks = 5;
  for (let i = 0; i <= yTicks; i++) {
    const val = minPnl + ((maxPnl - minPnl) * i) / yTicks;
    const y = yOf(val);
    ctx.strokeStyle = 'rgba(44, 60, 90, 0.42)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(w - pad.right, y);
    ctx.stroke();

    ctx.fillStyle = '#8a9bb8';
    ctx.fillText(fmtUsdShort(val), pad.left - 8, y);
  }

  // Zero PnL baseline
  const zeroY = yOf(0);
  if (zeroY >= pad.top && zeroY <= h - pad.bottom) {
    ctx.strokeStyle = 'rgba(203, 213, 225, 0.35)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(pad.left, zeroY);
    ctx.lineTo(w - pad.right, zeroY);
    ctx.stroke();
  }

  // X-axis ticks (spot price + % move)
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  const xTickIndices = [0, 12, 24, 36, 48, 60, 72];
  for (const idx of xTickIndices) {
    const pt = curve[Math.min(curve.length - 1, idx)];
    const x = xOf(pt.spot);
    ctx.strokeStyle = 'rgba(44, 60, 90, 0.28)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, pad.top);
    ctx.lineTo(x, h - pad.bottom);
    ctx.stroke();

    ctx.fillStyle = '#8a9bb8';
    ctx.fillText(fmtPrice(pt.spot), x, h - pad.bottom + 6);
    ctx.fillStyle = '#5b6d8a';
    const pctStr = `${pt.pctChange >= 0 ? '+' : ''}${Math.round(pt.pctChange)}%`;
    ctx.fillText(pctStr, x, h - pad.bottom + 20);
  }

  // Shaded rescue region where Hedged PnL > Unhedged PnL (downside/adverse shield zone)
  ctx.save();
  ctx.beginPath();
  let inRegion = false;
  for (let i = 0; i < curve.length; i++) {
    const pt = curve[i];
    const x = xOf(pt.spot);
    const yH = yOf(pt.hedgedPnl);
    if (i === 0) ctx.moveTo(x, yH);
    else ctx.lineTo(x, yH);
    if (pt.hedgedPnl > pt.unhedgedPnl) inRegion = true;
  }
  for (let i = curve.length - 1; i >= 0; i--) {
    const pt = curve[i];
    const x = xOf(pt.spot);
    const yU = yOf(Math.min(pt.hedgedPnl, pt.unhedgedPnl));
    ctx.lineTo(x, yU);
  }
  ctx.closePath();
  if (inRegion) {
    ctx.fillStyle = 'rgba(20, 241, 149, 0.10)';
    ctx.fill();
  }
  ctx.restore();

  // Vertical markers: Entry Spot, Unhedged Liq, Shield Strike
  const drawVLine = (spotVal, color, label, topOffset = 0) => {
    if (spotVal < minSpot || spotVal > maxSpot) return;
    const x = xOf(spotVal);
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.2;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(x, pad.top);
    ctx.lineTo(x, h - pad.bottom);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.font = '600 10px "JetBrains Mono", monospace';
    const tw = ctx.measureText(label).width + 10;
    const bx = Math.max(pad.left, Math.min(w - pad.right - tw, x - tw / 2));
    const by = pad.top + 3 + topOffset;
    ctx.fillStyle = 'rgba(6, 9, 15, 0.9)';
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.fillRect(bx, by, tw, 16);
    ctx.strokeRect(bx, by, tw, 16);
    ctx.fillStyle = color;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, bx + tw / 2, by + 8.5);
    ctx.restore();
  };

  drawVLine(hedge.perp.entryPrice, '#94a3b8', `ENTRY ${fmtPrice(hedge.perp.entryPrice)}`, 0);
  drawVLine(hedge.perp.liqPrice, '#f43f5e', `LIQ ${fmtPrice(hedge.perp.liqPrice)}`, 0);
  if (hedge.triggerSpot > 0) {
    const overlap = Math.abs(xOf(hedge.triggerSpot) - xOf(hedge.perp.liqPrice)) < 95;
    drawVLine(hedge.triggerSpot, '#b77cff', `SHIELD ${fmtPrice(hedge.triggerSpot)}`, overlap ? 20 : 0);
  }

  // Helper to stroke curve
  const strokeSeries = (getter, color, width, dash = []) => {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.setLineDash(dash);
    ctx.lineJoin = 'round';
    ctx.beginPath();
    curve.forEach((pt, idx) => {
      const x = xOf(pt.spot);
      const y = yOf(getter(pt));
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.restore();
  };

  // 1. Extra-margin baseline (cyan dotted)
  strokeSeries((p) => p.extraMarginPnl, '#38bdf8', 1.6, [3, 4]);
  // 2. Unhedged Perp PnL (rose dashed)
  strokeSeries((p) => p.unhedgedPnl, '#f43f5e', 2.0, [6, 4]);
  // 3. Combined Prediction-Shielded PnL (Solana mint solid)
  strokeSeries((p) => p.hedgedPnl, '#14f195', 2.6, []);

  // Hover crosshair
  if (hoverIndex !== null && curve[hoverIndex]) {
    const pt = curve[hoverIndex];
    const x = xOf(pt.spot);
    ctx.save();
    ctx.strokeStyle = 'rgba(241, 245, 249, 0.45)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, pad.top);
    ctx.lineTo(x, h - pad.bottom);
    ctx.stroke();

    const dot = (y, col) => {
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(x, y, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#06090f';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    };
    dot(yOf(pt.unhedgedPnl), '#f43f5e');
    dot(yOf(pt.extraMarginPnl), '#38bdf8');
    dot(yOf(pt.hedgedPnl), '#14f195');
    ctx.restore();

    if (tooltipEl) {
      const edge = pt.hedgedPnl - pt.unhedgedPnl;
      tooltipEl.style.display = 'block';
      const leftPos = x + 14 + 225 > w ? Math.max(8, x - 230) : x + 14;
      tooltipEl.style.left = `${leftPos}px`;
      tooltipEl.style.top = `${Math.max(8, Math.min(h - 135, yOf(pt.hedgedPnl) - 30))}px`;
      tooltipEl.innerHTML = `
        <div style="display:flex;justify-content:space-between;margin-bottom:5px;border-bottom:1px solid #1d283d;padding-bottom:4px;">
          <strong>${hedge.perp.symbol} ${fmtPrice(pt.spot)}</strong>
          <span class="${pt.pctChange >= 0 ? 'text-mint' : 'text-rose'}">${pt.pctChange >= 0 ? '+' : ''}${pt.pctChange.toFixed(1)}%</span>
        </div>
        <div style="display:flex;justify-content:space-between;"><span>Shielded PnL:</span><strong class="${pt.hedgedPnl >= 0 ? 'text-mint' : 'text-amber'}">${fmtUsdShort(pt.hedgedPnl)}</strong></div>
        <div style="display:flex;justify-content:space-between;"><span>Unhedged Perp:</span><span class="${pt.unhedgedPnl >= 0 ? 'text-mint' : 'text-rose'}">${fmtUsdShort(pt.unhedgedPnl)} ${pt.liquidatedUnhedged ? '(LIQ)' : ''}</span></div>
        <div style="display:flex;justify-content:space-between;"><span>Shield Net:</span><span class="text-violet">${fmtUsdShort(pt.shieldPnl)}</span></div>
        <div style="display:flex;justify-content:space-between;"><span>Extra-Margin:</span><span class="text-cyan">${fmtUsdShort(pt.extraMarginPnl)}</span></div>
        <div style="display:flex;justify-content:space-between;margin-top:4px;border-top:1px solid #1d283d;padding-top:4px;">
          <span>Shield Edge:</span><strong class="${edge >= 0 ? 'text-mint' : 'text-muted'}">${fmtUsdShort(edge)}</strong>
        </div>
      `;
    }
  } else if (tooltipEl) {
    tooltipEl.style.display = 'none';
  }

  // Bind mouse interaction once per canvas
  canvas._payoffMeta = { pad, plotW, curve, tooltipEl, hedge };
  if (!canvas._payoffBound) {
    canvas._payoffBound = true;
    canvas.addEventListener('mousemove', (e) => {
      const m = canvas._payoffMeta;
      if (!m) return;
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const frac = Math.max(0, Math.min(1, (mx - m.pad.left) / m.plotW));
      const idx = Math.round(frac * (m.curve.length - 1));
      renderPayoffChart(canvas, m.tooltipEl, m.hedge, idx);
    });
    canvas.addEventListener('mouseleave', () => {
      const m = canvas._payoffMeta;
      if (!m) return;
      renderPayoffChart(canvas, m.tooltipEl, m.hedge, null);
    });
  }
}

/**
 * Renders Cross-Venue Perp Funding APR vs Solana JLP Borrow Rate Bar Chart
 */
export function renderFundingBarChart(canvas, markets) {
  if (!canvas || !markets?.length) return;
  const { ctx, w, h } = setupCanvas(canvas);
  const pad = { top: 20, right: 16, bottom: 32, left: 54 };
  const plotW = w - pad.left - pad.right;
  const plotH = h - pad.top - pad.bottom;

  ctx.clearRect(0, 0, w, h);

  let minV = -15;
  let maxV = 25;
  for (const m of markets) {
    minV = Math.min(minV, m.fundingAprPct, -m.longBorrowAprPct);
    maxV = Math.max(maxV, m.fundingAprPct, m.longBorrowAprPct);
  }
  minV = Math.floor(minV / 10) * 10 - 5;
  maxV = Math.ceil(maxV / 10) * 10 + 5;

  const yOf = (v) => pad.top + (1 - (v - minV) / (maxV - minV)) * plotH;
  const zeroY = yOf(0);

  // Horizontal grid
  ctx.font = '10.5px "JetBrains Mono", monospace';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const val = minV + ((maxV - minV) * i) / 4;
    const y = yOf(val);
    ctx.strokeStyle = 'rgba(44, 60, 90, 0.38)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(w - pad.right, y);
    ctx.stroke();
    ctx.fillStyle = '#8a9bb8';
    ctx.fillText(`${val >= 0 ? '+' : ''}${val.toFixed(0)}%`, pad.left - 8, y);
  }

  ctx.strokeStyle = 'rgba(203, 213, 225, 0.35)';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(pad.left, zeroY);
  ctx.lineTo(w - pad.right, zeroY);
  ctx.stroke();

  const groupW = plotW / markets.length;
  const barW = Math.min(26, groupW * 0.28);

  markets.forEach((m, i) => {
    const cx = pad.left + groupW * (i + 0.5);

    // Bar 1: Cross-Venue Funding APR
    const yF = yOf(m.fundingAprPct);
    ctx.fillStyle = m.fundingAprPct >= 0 ? '#14f195' : '#f43f5e';
    ctx.fillRect(cx - barW - 2, Math.min(zeroY, yF), barW, Math.max(2, Math.abs(yF - zeroY)));

    // Bar 2: Jupiter Perps JLP Long Borrow APR
    const yB = yOf(m.longBorrowAprPct);
    ctx.fillStyle = '#38bdf8';
    ctx.fillRect(cx + 2, Math.min(zeroY, yB), barW, Math.max(2, Math.abs(yB - zeroY)));

    // Label
    ctx.fillStyle = '#cbd5e1';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(m.symbol, cx, h - pad.bottom + 8);
  });
}

/**
 * Renders Cascade Stress Lab Grouped Comparison Chart (Unhedged vs Shielded PnL per Leg)
 */
export function renderStressChart(canvas, stressReport) {
  if (!canvas || !stressReport?.legs?.length) return;
  const { ctx, w, h } = setupCanvas(canvas);
  const pad = { top: 22, right: 16, bottom: 32, left: 62 };
  const plotW = w - pad.left - pad.right;
  const plotH = h - pad.top - pad.bottom;

  ctx.clearRect(0, 0, w, h);

  const legs = stressReport.legs;
  let minV = -100;
  let maxV = 100;
  for (const l of legs) {
    minV = Math.min(minV, l.unhedgedPnlUsd, l.netPnlWithShield);
    maxV = Math.max(maxV, l.unhedgedPnlUsd, l.netPnlWithShield);
  }
  const span = Math.max(200, maxV - minV);
  minV -= span * 0.14;
  maxV += span * 0.14;

  const yOf = (v) => pad.top + (1 - (v - minV) / (maxV - minV)) * plotH;
  const zeroY = yOf(0);

  ctx.font = '10.5px "JetBrains Mono", monospace';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const val = minV + ((maxV - minV) * i) / 4;
    const y = yOf(val);
    ctx.strokeStyle = 'rgba(44, 60, 90, 0.38)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(w - pad.right, y);
    ctx.stroke();
    ctx.fillStyle = '#8a9bb8';
    ctx.fillText(fmtUsdShort(val), pad.left - 8, y);
  }

  ctx.strokeStyle = 'rgba(203, 213, 225, 0.4)';
  ctx.beginPath();
  ctx.moveTo(pad.left, zeroY);
  ctx.lineTo(w - pad.right, zeroY);
  ctx.stroke();

  const groupW = plotW / legs.length;
  const barW = Math.min(34, groupW * 0.28);

  legs.forEach((l, i) => {
    const cx = pad.left + groupW * (i + 0.5);

    const yU = yOf(l.unhedgedPnlUsd);
    ctx.fillStyle = '#f43f5e';
    ctx.fillRect(cx - barW - 3, Math.min(zeroY, yU), barW, Math.max(2, Math.abs(yU - zeroY)));

    const yH = yOf(l.netPnlWithShield);
    ctx.fillStyle = l.netPnlWithShield >= 0 ? '#14f195' : '#38bdf8';
    ctx.fillRect(cx + 3, Math.min(zeroY, yH), barW, Math.max(2, Math.abs(yH - zeroY)));

    ctx.fillStyle = '#cbd5e1';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(`${l.symbol} ${l.leverage}x ${l.side[0]}`, cx, h - pad.bottom + 8);
  });
}
