/**
 * DELTAFORGE Lightweight Local Server + Solana Actions (Blink) Endpoint
 * Zero external dependencies (Node >= 20 native http + fs + fetch).
 * - Serves static terminal from ../docs/
 * - Exposes Solana Actions spec: GET /actions.json, GET/POST /api/actions/hedge
 * - Exposes GET /api/health
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDeltaForgeHedgeTx, buildSolanaBlinkSpec, DEFAULT_SIMULATION_PAYER, isValidSolanaPubkey } from '../docs/js/lib/solana-tx.js';
import { fetchSolanaNetworkState } from '../docs/js/lib/feeds.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOCS_DIR = path.resolve(__dirname, '../docs');
const PORT = Number(process.env.PORT || 4173);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const ACTIONS_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Action-Version, X-Blockchain-Ids',
  'X-Action-Version': '2.1.3',
  'X-Blockchain-Ids': 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
};

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    ...ACTIONS_CORS_HEADERS,
    ...extraHeaders
  });
  res.end(body);
}

async function readJsonBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 65536) throw new Error('Payload too large');
  }
  return raw ? JSON.parse(raw) : {};
}

export function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

      if (req.method === 'OPTIONS') {
        res.writeHead(204, ACTIONS_CORS_HEADERS);
        res.end();
        return;
      }

      // Health endpoint
      if (url.pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          app: 'DELTAFORGE',
          version: '1.0.0',
          solanaActions: '/api/actions/hedge',
          timestamp: new Date().toISOString()
        });
        return;
      }

      // Solana Actions (Blink) GET metadata + POST v0 VersionedTransaction builder
      if (url.pathname === '/api/actions/hedge') {
        const perp = url.searchParams.get('perp') || 'SOL-PERP';
        const side = (url.searchParams.get('side') || 'LONG').toUpperCase();
        const collateralUsd = Number(url.searchParams.get('collateral') || 2000);
        const leverage = Number(url.searchParams.get('leverage') || 5);
        const shieldId = url.searchParams.get('shieldId') || 'POLY-701579';
        const shieldSide = (url.searchParams.get('shieldSide') || 'YES').toUpperCase();
        const shares = Number(url.searchParams.get('shares') || 2000);
        const coverage = Number(url.searchParams.get('coverage') || 1.0);
        const adjShares = Math.max(1, Math.round(shares * coverage));
        const estCost = adjShares * 0.2;

        const baseUrl = `http://${req.headers.host || `127.0.0.1:${PORT}`}`;

        if (req.method === 'GET') {
          const spec = buildSolanaBlinkSpec({
            baseUrl,
            perpMarket: perp,
            side,
            collateralUsd,
            leverage,
            shieldMarketId: shieldId,
            shieldLabel: shieldId,
            shieldSide,
            shieldShares: adjShares,
            shieldCostUsd: estCost
          });
          sendJson(res, 200, spec);
          return;
        }

        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          const account = body.account || DEFAULT_SIMULATION_PAYER;
          if (!isValidSolanaPubkey(account)) {
            sendJson(res, 400, { error: 'Invalid Solana account pubkey' });
            return;
          }
          const net = await fetchSolanaNetworkState();
          const tx = buildDeltaForgeHedgeTx({
            feePayer: account,
            recentBlockhash: net.blockhash,
            priorityFeeMicroLamports: net.priorityFeesMicroLamports.fast,
            perpMarket: perp,
            side,
            collateralUsd,
            leverage,
            shieldMarketId: shieldId,
            shieldLabel: shieldId,
            shieldSide,
            shieldShares: adjShares,
            shieldCostUsd: estCost
          });
          sendJson(res, 200, {
            transaction: tx.base64,
            message: `DeltaForge atomic hedge ticket ready (${side} ${perp} ${leverage}x + ${adjShares} ${shieldSide} shares)`
          });
          return;
        }
      }

      // Static file server from docs/
      let relPath = decodeURIComponent(url.pathname);
      if (relPath === '/' || relPath === '') relPath = '/index.html';
      const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
      const filePath = path.join(DOCS_DIR, safePath);

      if (!filePath.startsWith(DOCS_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream' };
      if (relPath === '/actions.json') Object.assign(headers, ACTIONS_CORS_HEADERS);

      res.writeHead(200, headers);
      fs.createReadStream(filePath).pipe(res);
    } catch (err) {
      sendJson(res, 500, { error: err.message || 'Internal Server Error' });
    }
  });
}

// Start server when executed directly
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const srv = createServer();
  srv.listen(PORT, '127.0.0.1', () => {
    console.log(`DELTAFORGE Terminal running at http://127.0.0.1:${PORT}`);
    console.log(`Solana Actions Blink endpoint: http://127.0.0.1:${PORT}/api/actions/hedge`);
  });
}
