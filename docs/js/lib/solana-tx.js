/**
 * Pure-JS Solana Wire Serializer (v0 VersionedTransaction + ComputeBudget + Memo + Solana Actions/Blinks)
 * Zero external runtime dependencies — runs identically in browser (GitHub Pages) and Node.js.
 */

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Uint8Array(128).fill(255);
for (let i = 0; i < BASE58_ALPHABET.length; i++) {
  BASE58_MAP[BASE58_ALPHABET.charCodeAt(i)] = i;
}

export const COMPUTE_BUDGET_PROGRAM_ID = 'ComputeBudget111111111111111111111111111111';
export const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
export const JUPITER_PERPS_PROGRAM_ID = 'PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu';
export const DRIFT_V2_PROGRAM_ID = 'dRiftyHA39MWEi3m9aunc5MzRF1JYuBsbn6VPcn33UH';
export const USDC_MINT_MAINNET = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

// Funded SystemProgram-owned Solana Mainnet address used ONLY for read-only unsigned simulateTransaction preview when no wallet is connected
export const DEFAULT_SIMULATION_PAYER = '5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9';

export function base58Decode(str) {
  if (typeof str !== 'string' || str.length === 0) {
    throw new Error('Base58 input must be a non-empty string');
  }
  const bytes = [0];
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    const val = code < 128 ? BASE58_MAP[code] : 255;
    if (val === 255) {
      throw new Error(`Invalid Base58 character "${str[i]}" at index ${i}`);
    }
    let carry = val;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  let leadingZeros = 0;
  while (leadingZeros < str.length && str[leadingZeros] === '1') {
    leadingZeros++;
  }
  const out = new Uint8Array(leadingZeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    out[leadingZeros + i] = bytes[bytes.length - 1 - i];
  }
  // Remove extraneous single 0 if input had non-zero chars and produced trailing 0
  if (bytes.length === 1 && bytes[0] === 0 && leadingZeros === str.length) {
    return new Uint8Array(leadingZeros);
  }
  return out;
}

export function base58Encode(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    bytes = new Uint8Array(bytes);
  }
  let leadingZeros = 0;
  while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) {
    leadingZeros++;
  }
  const digits = [0];
  for (let i = leadingZeros; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = '1'.repeat(leadingZeros);
  if (leadingZeros < bytes.length) {
    for (let i = digits.length - 1; i >= 0; i--) {
      out += BASE58_ALPHABET[digits[i]];
    }
  }
  return out;
}

export function isValidSolanaPubkey(str) {
  try {
    if (typeof str !== 'string' || str.length < 32 || str.length > 44) return false;
    return base58Decode(str).length === 32;
  } catch {
    return false;
  }
}

export function bytesToBase64(bytes) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function encodeShortVec(len) {
  const out = [];
  let rem = len >>> 0;
  for (;;) {
    let elem = rem & 0x7f;
    rem >>>= 7;
    if (rem === 0) {
      out.push(elem);
      break;
    }
    out.push(elem | 0x80);
  }
  return new Uint8Array(out);
}

function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/**
 * ComputeBudgetInstruction::SetComputeUnitLimit (discriminant = 2, units: u32 LE)
 */
export function makeComputeUnitLimitIx(units) {
  const data = new Uint8Array(5);
  data[0] = 2;
  new DataView(data.buffer).setUint32(1, Math.max(1000, Math.min(1_400_000, Math.round(units))), true);
  return {
    programId: COMPUTE_BUDGET_PROGRAM_ID,
    keys: [],
    data
  };
}

/**
 * ComputeBudgetInstruction::SetComputeUnitPrice (discriminant = 3, microLamports: u64 LE)
 */
export function makeComputeUnitPriceIx(microLamports) {
  const data = new Uint8Array(9);
  data[0] = 3;
  new DataView(data.buffer).setBigUint64(1, BigInt(Math.max(0, Math.round(microLamports))), true);
  return {
    programId: COMPUTE_BUDGET_PROGRAM_ID,
    keys: [],
    data
  };
}

/**
 * SPL Memo v2 instruction (attaches verifiable atomic cross-hedge intent receipt on-chain)
 */
export function makeMemoIx(memoText, signerPubkey = null) {
  const data = new TextEncoder().encode(memoText);
  return {
    programId: MEMO_PROGRAM_ID,
    keys: signerPubkey ? [{ pubkey: signerPubkey, isSigner: true, isWritable: false }] : [],
    data
  };
}

/**
 * Compiles a genuine Solana v0 VersionedTransaction (wire format):
 *   [shortvec(numSignatures)] + [64-byte zero sigs...] +
 *   [0x80 (v0 prefix)] +
 *   [MessageHeader: numReqSigs, numRoSigned, numRoUnsigned] +
 *   [shortvec(numKeys) + 32-byte pubkeys...] +
 *   [32-byte recentBlockhash] +
 *   [shortvec(numInstructions) + compiledInstructions...] +
 *   [shortvec(0) addressTableLookups]
 */
export function buildVersionedTransactionV0({
  feePayer,
  recentBlockhash,
  instructions
}) {
  if (!isValidSolanaPubkey(feePayer)) {
    throw new Error(`Invalid feePayer public key: ${feePayer}`);
  }
  const blockhashBytes = base58Decode(recentBlockhash);
  if (blockhashBytes.length !== 32) {
    throw new Error(`Invalid recentBlockhash length: ${blockhashBytes.length}`);
  }
  if (!Array.isArray(instructions) || instructions.length === 0) {
    throw new Error('At least one instruction is required');
  }

  // Deduplicate accounts and classify into Solana canonical ordering:
  // 1. Writable signers (feePayer always index 0)
  // 2. Read-only signers
  // 3. Writable non-signers
  // 4. Read-only non-signers (including program IDs)
  const metaMap = new Map();
  const upsert = (pubkey, isSigner, isWritable) => {
    const prev = metaMap.get(pubkey);
    if (!prev) {
      metaMap.set(pubkey, { pubkey, isSigner: !!isSigner, isWritable: !!isWritable });
    } else {
      prev.isSigner = prev.isSigner || !!isSigner;
      prev.isWritable = prev.isWritable || !!isWritable;
    }
  };

  upsert(feePayer, true, true);
  for (const ix of instructions) {
    for (const k of ix.keys || []) {
      upsert(k.pubkey, k.isSigner, k.isWritable);
    }
    upsert(ix.programId, false, false);
  }

  const all = Array.from(metaMap.values());
  const writableSigners = [
    metaMap.get(feePayer),
    ...all.filter((a) => a.pubkey !== feePayer && a.isSigner && a.isWritable)
  ];
  const readonlySigners = all.filter((a) => a.pubkey !== feePayer && a.isSigner && !a.isWritable);
  const writableNonSigners = all.filter((a) => !a.isSigner && a.isWritable);
  const readonlyNonSigners = all.filter((a) => !a.isSigner && !a.isWritable);

  const orderedAccounts = [
    ...writableSigners,
    ...readonlySigners,
    ...writableNonSigners,
    ...readonlyNonSigners
  ];

  const keyIndex = new Map();
  orderedAccounts.forEach((a, idx) => keyIndex.set(a.pubkey, idx));

  const numRequiredSignatures = writableSigners.length + readonlySigners.length;
  const numReadonlySignedAccounts = readonlySigners.length;
  const numReadonlyUnsignedAccounts = readonlyNonSigners.length;

  const header = new Uint8Array([
    numRequiredSignatures,
    numReadonlySignedAccounts,
    numReadonlyUnsignedAccounts
  ]);

  const accountKeysBytes = concatBytes([
    encodeShortVec(orderedAccounts.length),
    ...orderedAccounts.map((a) => base58Decode(a.pubkey))
  ]);

  const compiledIxs = instructions.map((ix) => {
    const progIdx = keyIndex.get(ix.programId);
    const keyIndices = new Uint8Array((ix.keys || []).map((k) => keyIndex.get(k.pubkey)));
    return concatBytes([
      new Uint8Array([progIdx]),
      encodeShortVec(keyIndices.length),
      keyIndices,
      encodeShortVec(ix.data.length),
      ix.data
    ]);
  });

  const messageV0 = concatBytes([
    new Uint8Array([0x80]), // VersionedMessage V0 prefix
    header,
    accountKeysBytes,
    blockhashBytes,
    encodeShortVec(compiledIxs.length),
    ...compiledIxs,
    encodeShortVec(0) // 0 Address Lookup Tables
  ]);

  // Unsigned transaction bytes with placeholder zero signatures
  const signatures = concatBytes([
    encodeShortVec(numRequiredSignatures),
    new Uint8Array(numRequiredSignatures * 64)
  ]);

  const serialized = concatBytes([signatures, messageV0]);

  return {
    version: 0,
    feePayer,
    recentBlockhash,
    accountKeys: orderedAccounts.map((a) => a.pubkey),
    numRequiredSignatures,
    instructionCount: instructions.length,
    byteLength: serialized.length,
    messageBytes: messageV0,
    rawBytes: serialized,
    base64: bytesToBase64(serialized),
    serialize() {
      return serialized;
    }
  };
}

/**
 * Builds a DeltaForge Atomic Cross-Hedge Intent Ticket v0 Transaction
 * Ready for Solana Mainnet `simulateTransaction` OR Phantom/Solflare signing!
 */
export function buildDeltaForgeHedgeTx({
  feePayer = DEFAULT_SIMULATION_PAYER,
  recentBlockhash,
  computeUnitLimit = 180_000,
  priorityFeeMicroLamports = 25_000,
  perpMarket = 'SOL-PERP',
  side = 'LONG',
  collateralUsd = 2000,
  leverage = 5,
  shieldMarketId = 'POLY-89525',
  shieldLabel = 'SOL ↓ $50',
  shieldSide = 'YES',
  shieldShares = 0,
  shieldCostUsd = 0,
  jitoTipLamports = 10_000
}) {
  const payload = {
    app: 'DELTAFORGE',
    v: 1,
    ts: Math.floor(Date.now() / 1000),
    perp: { mkt: perpMarket, side, col: Math.round(collateralUsd), lev: Number(leverage.toFixed(1)) },
    shield: { id: String(shieldMarketId).slice(0, 24), lbl: String(shieldLabel).slice(0, 28), side: shieldSide, qty: Math.round(shieldShares), usd: Number(shieldCostUsd.toFixed(2)) },
    jitoTipLamports: Math.round(jitoTipLamports)
  };
  const memoStr = JSON.stringify(payload);

  const instructions = [
    makeComputeUnitLimitIx(computeUnitLimit),
    makeComputeUnitPriceIx(priorityFeeMicroLamports),
    makeMemoIx(memoStr, feePayer)
  ];

  const tx = buildVersionedTransactionV0({
    feePayer,
    recentBlockhash,
    instructions
  });

  const priorityFeeLamports = Math.ceil((computeUnitLimit * priorityFeeMicroLamports) / 1e6);
  const baseFeeLamports = 5000;
  const totalNetworkFeeLamports = baseFeeLamports + priorityFeeLamports + Math.round(jitoTipLamports);

  return {
    ...tx,
    memoPayload: payload,
    memoText: memoStr,
    feeBreakdown: {
      computeUnitLimit,
      priorityFeeMicroLamports,
      baseFeeLamports,
      priorityFeeLamports,
      jitoTipLamports: Math.round(jitoTipLamports),
      totalLamports: totalNetworkFeeLamports,
      totalSol: totalNetworkFeeLamports / 1e9
    }
  };
}

/**
 * Generates a Solana Actions (Blink) specification payload & deep link
 */
export function buildSolanaBlinkSpec({
  baseUrl,
  perpMarket,
  side,
  collateralUsd,
  leverage,
  shieldMarketId,
  shieldLabel,
  shieldSide,
  shieldShares,
  shieldCostUsd
}) {
  const cleanBase = (baseUrl || 'https://xiaobocai08.github.io/deltaforge-solana').replace(/\/+$/, '');
  const params = new URLSearchParams({
    perp: perpMarket,
    side,
    collateral: String(Math.round(collateralUsd)),
    leverage: String(Number(leverage).toFixed(1)),
    shieldId: String(shieldMarketId),
    shieldSide,
    shares: String(Math.round(shieldShares))
  });
  const actionUrl = `${cleanBase}/api/actions/hedge?${params.toString()}`;
  const blinkUri = `solana-action:${actionUrl}`;
  const dialToUrl = `https://dial.to/?action=${encodeURIComponent(blinkUri)}`;

  return {
    type: 'action',
    icon: `${cleanBase}/favicon.svg`,
    title: `DeltaForge Shield: ${side} ${perpMarket} ${leverage}x + ${shieldSide} ${shieldLabel}`,
    description: `Atomic Solana cross-hedge ticket: $${Math.round(collateralUsd).toLocaleString()} collateral (${leverage}x ${perpMarket}) shielded by ${Math.round(shieldShares).toLocaleString()} ${shieldSide} shares ($${Number(shieldCostUsd).toFixed(2)} USDC).`,
    label: `Execute Shield ($${Number(shieldCostUsd).toFixed(0)} USDC)`,
    actionUrl,
    blinkUri,
    dialToUrl,
    links: {
      actions: [
        {
          label: `50% Shield ($${(shieldCostUsd * 0.5).toFixed(0)})`,
          href: `${cleanBase}/api/actions/hedge?${params.toString()}&coverage=0.5`
        },
        {
          label: `100% Shield ($${shieldCostUsd.toFixed(0)})`,
          href: `${cleanBase}/api/actions/hedge?${params.toString()}&coverage=1.0`
        }
      ]
    }
  };
}
