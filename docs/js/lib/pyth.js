/**
 * Solana Mainnet Pyth Pull Oracle (PriceUpdateV2) Binary Decoder
 * Program: rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ
 * Pure ES module — works in both browser (DataView/Uint8Array) and Node.js.
 */

export const PYTH_RECEIVER_PROGRAM_ID = 'rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ';

export const PYTH_SOLANA_ACCOUNTS = {
  SOL: {
    symbol: 'SOL',
    pair: 'SOL/USD',
    account: '7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE',
    feedId: 'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d'
  },
  BTC: {
    symbol: 'BTC',
    pair: 'BTC/USD',
    account: '4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo',
    feedId: 'e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43'
  },
  ETH: {
    symbol: 'ETH',
    pair: 'ETH/USD',
    account: '42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC',
    feedId: 'ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace'
  },
  JUP: {
    symbol: 'JUP',
    pair: 'JUP/USD',
    account: '7dbob1psH1iZBS7qPsm3Kwbf5DzSXK8Jyg31CTgTnxH5',
    feedId: '0a0408d619e9380abad35060f9192039ed5042fa6f82301d0e48bb52be830996'
  }
};

export function base64ToBytes(b64) {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(b64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Decodes a Pyth PriceUpdateV2 Anchor account on Solana Mainnet.
 * Layout (133 or 134 bytes):
 *   0..8:    Anchor discriminator
 *   8..40:   write_authority (Pubkey)
 *   40:      VerificationLevel enum tag (0 = Partial { num_signatures: u8 } -> 2 bytes; 1 = Full -> 1 byte)
 *   off..+32: feed_id ([u8; 32])
 *   +32..+40: price (i64 LE)
 *   +40..+48: conf (u64 LE)
 *   +48..+52: exponent (i32 LE)
 *   +52..+60: publish_time (i64 LE)
 *   +60..+68: prev_publish_time (i64 LE)
 *   +68..+76: ema_price (i64 LE)
 *   +76..+84: ema_conf (u64 LE)
 */
export function decodePythPriceUpdateV2(base64OrBytes, meta = {}) {
  const bytes = typeof base64OrBytes === 'string' ? base64ToBytes(base64OrBytes) : base64OrBytes;
  if (!(bytes instanceof Uint8Array) || bytes.length < 125) {
    throw new Error(`Invalid Pyth PriceUpdateV2 buffer length: ${bytes?.length ?? 0}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const verificationTag = view.getUint8(40);
  if (verificationTag !== 0 && verificationTag !== 1) {
    throw new Error(`Unexpected Pyth VerificationLevel tag: ${verificationTag}`);
  }
  const off = verificationTag === 1 ? 41 : 42;
  if (bytes.length < off + 84) {
    throw new Error(`Truncated Pyth PriceUpdateV2 payload (${bytes.length} bytes)`);
  }

  const feedId = bytesToHex(bytes.subarray(off, off + 32));
  const rawPrice = view.getBigInt64(off + 32, true);
  const rawConf = view.getBigUint64(off + 40, true);
  const exponent = view.getInt32(off + 48, true);
  const publishTime = Number(view.getBigInt64(off + 52, true));
  const prevPublishTime = Number(view.getBigInt64(off + 60, true));
  const rawEmaPrice = view.getBigInt64(off + 68, true);
  const rawEmaConf = view.getBigUint64(off + 76, true);

  const scale = Math.pow(10, exponent);
  const price = Number(rawPrice) * scale;
  const conf = Number(rawConf) * scale;
  const emaPrice = Number(rawEmaPrice) * scale;
  const emaConf = Number(rawEmaConf) * scale;
  const confBps = price > 0 ? (conf / price) * 10000 : 0;

  return {
    symbol: meta.symbol || null,
    account: meta.account || null,
    feedId,
    verificationLevel: verificationTag === 1 ? 'Full' : 'Partial',
    price,
    conf,
    confBps,
    exponent,
    emaPrice,
    emaConf,
    publishTime,
    prevPublishTime,
    publishedAt: new Date(publishTime * 1000).toISOString(),
    source: 'Pyth On-Chain PriceUpdateV2 (Solana Mainnet)'
  };
}
