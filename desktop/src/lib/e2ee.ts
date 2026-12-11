// WebCrypto Mutual-Auth ECDH P-256 + HKDF-SHA256 + AES-256-GCM E2EE
// Matches Go pkg/crypto/e2ee.go byte-for-byte.

import { base64ToBytes, bytesToBase64 } from './protocol';

const enc = new TextEncoder();
const PREFIX_C2A = new Uint8Array([0x43, 0x32, 0x41, 0x00]); // "C2A\0"
const PREFIX_A2C = new Uint8Array([0x41, 0x32, 0x43, 0x00]); // "A2C\0"

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

function uint64BE(n: bigint): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(8));
  new DataView(buf.buffer).setBigUint64(0, n, false);
  return buf;
}

function readUint64BE(buf: Uint8Array, offset = 0): bigint {
  return new DataView(buf.buffer, buf.byteOffset + offset, 8).getBigUint64(0, false);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function hmacSHA256(secret: string, data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, toArrayBufferView(data));
  return new Uint8Array(sig);
}

async function deriveAES256Key(sharedSecret: ArrayBuffer, salt: Uint8Array, info: string): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey('raw', sharedSecret, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toArrayBufferView(salt),
      info: enc.encode(info),
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export interface AuthInitMsg {
  type: 'auth_init';
  client_pub: string;
  nonce: string;
  timestamp: number;
  mac: string;
}

export interface AuthRespMsg {
  type: string;
  agent_pub?: string;
  nonce?: string;
  mac?: string;
  error?: string;
}

export interface ClientHandshakeContext {
  privKey: CryptoKey;
  clientPubBytes: Uint8Array;
  clientNonce: Uint8Array;
  secret: string;
}

export async function createClientAuthInit(accessSecret: string): Promise<{
  initMsg: AuthInitMsg;
  ctx: ClientHandshakeContext;
}> {
  const kp = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const clientNonce = crypto.getRandomValues(new Uint8Array(16));
  const timestamp = Math.floor(Date.now() / 1000);

  const macInput = concatBytes(
    enc.encode('timcontrol-c2a|'),
    pubRaw,
    clientNonce,
    uint64BE(BigInt(timestamp))
  );
  const mac = await hmacSHA256(accessSecret, macInput);

  return {
    initMsg: {
      type: 'auth_init',
      client_pub: bytesToBase64(pubRaw),
      nonce: bytesToBase64(clientNonce),
      timestamp,
      mac: bytesToBase64(mac),
    },
    ctx: {
      privKey: kp.privateKey,
      clientPubBytes: pubRaw,
      clientNonce,
      secret: accessSecret,
    },
  };
}

export async function completeClientHandshake(
  ctx: ClientHandshakeContext,
  resp: AuthRespMsg
): Promise<E2EECipher> {
  if (!resp || resp.type !== 'auth_resp') {
    throw new Error(resp?.error || '认证失败：被控端拒绝连接');
  }
  if (!resp.agent_pub || !resp.nonce || !resp.mac) {
    throw new Error('被控端握手响应不完整');
  }

  const agentPubBytes = base64ToBytes(resp.agent_pub);
  const agentNonce = base64ToBytes(resp.nonce);
  const agentMAC = base64ToBytes(resp.mac);

  const expectedMAC = await hmacSHA256(
    ctx.secret,
    concatBytes(
      enc.encode('timcontrol-a2c|'),
      agentPubBytes,
      agentNonce,
      ctx.clientNonce,
      ctx.clientPubBytes
    )
  );
  if (!constantTimeEqual(agentMAC, expectedMAC)) {
    throw new Error('被控端身份验证失败（访问密钥不匹配或存在中间人风险）');
  }

  const peerPubKey = await crypto.subtle.importKey(
    'raw',
    toArrayBufferView(agentPubBytes),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const sharedBits = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: peerPubKey },
    ctx.privKey,
    256
  );

  const salt = concatBytes(ctx.clientNonce, agentNonce);
  const sendKey = await deriveAES256Key(sharedBits, salt, 'timcontrol-aes256-c2a');
  const recvKey = await deriveAES256Key(sharedBits, salt, 'timcontrol-aes256-a2c');

  return new E2EECipher(sendKey, recvKey, sharedBits, salt);
}

export class E2EECipher {
  private sendSeq = 0n;
  private recvSeq = 0n;
  private sendChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly sendKey: CryptoKey,
    private readonly recvKey: CryptoKey,
    private readonly sharedBits?: ArrayBuffer,
    private readonly salt?: Uint8Array
  ) {}

  async deriveSubCipher(label: string): Promise<E2EECipher> {
    if (!this.sharedBits || !this.salt || !label) {
      throw new Error('无法派生子通道密钥');
    }
    const sendKey = await deriveAES256Key(this.sharedBits, this.salt, `timcontrol-aes256-${label}-c2a`);
    const recvKey = await deriveAES256Key(this.sharedBits, this.salt, `timcontrol-aes256-${label}-a2c`);
    return new E2EECipher(sendKey, recvKey, this.sharedBits, this.salt);
  }

  // Ensures strict in-order encryption and transmission so seq numbers never arrive out-of-order.
  encryptOrdered(plaintext: Uint8Array, onEncrypted: (ct: Uint8Array) => void): Promise<void> {
    const task = this.sendChain.then(async () => {
      this.sendSeq += 1n;
      const seqBytes = uint64BE(this.sendSeq);
      const nonce = concatBytes(PREFIX_C2A, seqBytes);
      const ctBuf = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce, additionalData: seqBytes },
        this.sendKey,
        toArrayBufferView(plaintext)
      );
      const packet = concatBytes(seqBytes, new Uint8Array(ctBuf));
      onEncrypted(packet);
    });
    this.sendChain = task.catch(() => {});
    return task;
  }

  async decrypt(packet: Uint8Array): Promise<Uint8Array> {
    if (packet.byteLength < 8 + 16) {
      throw new Error('encrypted packet too short');
    }
    const seq = readUint64BE(packet, 0);
    const expected = this.recvSeq + 1n;
    if (seq !== expected) {
      throw new Error(`sequence mismatch: got ${seq}, want ${expected}`);
    }
    this.recvSeq = seq;

    const seqBytes = toArrayBufferView(packet.subarray(0, 8));
    const nonce = concatBytes(PREFIX_A2C, seqBytes);
    const ptBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: seqBytes },
      this.recvKey,
      toArrayBufferView(packet.subarray(8))
    );
    return new Uint8Array(ptBuf);
  }
}
