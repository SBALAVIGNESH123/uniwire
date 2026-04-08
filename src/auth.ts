/**
 * UniWire — SCRAM-SHA-256 Authentication
 *
 * Implements the SASL SCRAM-SHA-256 authentication mechanism
 * as specified in RFC 5802 / RFC 7677 for PostgreSQL wire protocol.
 *
 * Flow:
 *   1. Server → AuthenticationSASL (mechanism list)
 *   2. Client → SASLInitialResponse (client-first-message)
 *   3. Server → AuthenticationSASLContinue (server-first-message)
 *   4. Client → SASLResponse (client-final-message)
 *   5. Server → AuthenticationSASLFinal (server-final-message)
 *   6. Server → AuthenticationOk
 *
 * Auth modes:
 *   - "trust": Accept all connections (current behavior, for development)
 *   - "scram-sha-256": Full SASL SCRAM-SHA-256 challenge-response
 */

import * as crypto from 'crypto';
import { logger } from './logger';

export type AuthMode = 'trust' | 'scram-sha-256';

export interface AuthConfig {
  mode: AuthMode;
  users?: Record<string, string>; // username → password
}

/**
 * State machine for a single SCRAM-SHA-256 authentication session.
 */
export class ScramSession {
  private serverNonce: string;
  private clientNonce: string = '';
  private clientFirstMessageBare: string = '';
  private authMessage: string = '';
  private storedKey: Buffer = Buffer.alloc(0);
  private serverKey: Buffer = Buffer.alloc(0);
  private salt: Buffer;
  private iterations: number;
  private username: string;
  private password: string;

  constructor(username: string, password: string) {
    this.username = username;
    this.password = password;
    this.serverNonce = crypto.randomBytes(18).toString('base64');
    this.salt = crypto.randomBytes(16);
    this.iterations = 4096;

    // Pre-compute SCRAM keys from password
    const saltedPassword = this.hi(
      Buffer.from(this.normalize(password), 'utf-8'),
      this.salt,
      this.iterations
    );

    const clientKey = this.hmac(saltedPassword, 'Client Key');
    this.storedKey = this.hash(clientKey);
    this.serverKey = this.hmac(saltedPassword, 'Server Key');
  }

  /**
   * Process the client-first-message and generate server-first-message.
   * @param clientFirstMessage - e.g., "n,,n=user,r=clientnonce"
   * @returns server-first-message string
   */
  processClientFirst(clientFirstMessage: string): string {
    // Parse: starts with "n,," (no channel binding) then "n=user,r=nonce"
    const withoutHeader = clientFirstMessage.replace(/^[nyp]=.*?,/, '').replace(/^,/, '');
    this.clientFirstMessageBare = withoutHeader;

    // Extract client nonce
    const parts = withoutHeader.split(',');
    for (const part of parts) {
      if (part.startsWith('r=')) {
        this.clientNonce = part.substring(2);
      }
    }

    // Build combined nonce
    const combinedNonce = this.clientNonce + this.serverNonce;

    // Server-first-message
    const serverFirstMessage = `r=${combinedNonce},s=${this.salt.toString('base64')},i=${this.iterations}`;

    return serverFirstMessage;
  }

  /**
   * Process the client-final-message and generate server-final-message.
   * @param clientFinalMessage - e.g., "c=biws,r=combinednonce,p=proof"
   * @returns { success: boolean, serverFinalMessage: string }
   */
  processClientFinal(clientFinalMessage: string): { success: boolean; serverFinalMessage: string } {
    // Parse client-final-message
    const parts = clientFinalMessage.split(',');
    let clientProof = '';
    const clientFinalWithoutProof: string[] = [];

    for (const part of parts) {
      if (part.startsWith('p=')) {
        clientProof = part.substring(2);
      } else {
        clientFinalWithoutProof.push(part);
      }
    }

    // Re-generate server-first-message for auth message construction
    const combinedNonce = this.clientNonce + this.serverNonce;
    const serverFirstMessage = `r=${combinedNonce},s=${this.salt.toString('base64')},i=${this.iterations}`;

    // AuthMessage = client-first-message-bare + "," + server-first-message + "," + client-final-message-without-proof
    this.authMessage = [
      this.clientFirstMessageBare,
      serverFirstMessage,
      clientFinalWithoutProof.join(','),
    ].join(',');

    // Verify client proof
    const clientSignature = this.hmac(this.storedKey, this.authMessage);
    const recoveredClientKey = Buffer.from(
      Buffer.from(clientProof, 'base64').map((b, i) => b ^ clientSignature[i])
    );
    const recoveredStoredKey = this.hash(recoveredClientKey);

    const success = crypto.timingSafeEqual(recoveredStoredKey, this.storedKey);

    // Compute server signature for server-final-message
    const serverSignature = this.hmac(this.serverKey, this.authMessage);
    const serverFinalMessage = success
      ? `v=${serverSignature.toString('base64')}`
      : `e=invalid-proof`;

    if (!success) {
      logger.warn('SCRAM authentication failed', { username: this.username });
    } else {
      logger.info('SCRAM authentication succeeded', { username: this.username });
    }

    return { success, serverFinalMessage };
  }

  // ─── Crypto Helpers ────────────────────────────────────────────────────

  /** HMAC-SHA-256 */
  private hmac(key: Buffer, data: string | Buffer): Buffer {
    return crypto.createHmac('sha256', key).update(data).digest();
  }

  /** SHA-256 hash */
  private hash(data: Buffer): Buffer {
    return crypto.createHash('sha256').update(data).digest();
  }

  /** SaltedPassword = Hi(password, salt, iterations) — RFC 5802 */
  private hi(password: Buffer, salt: Buffer, iterations: number): Buffer {
    return crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  }

  /** SASLprep normalization (simplified — handles ASCII passwords) */
  private normalize(str: string): string {
    return str;
  }
}

// ─── PG Auth Message Builders ──────────────────────────────────────────────

/**
 * Build AuthenticationSASL message (server → client).
 * Lists available SASL mechanisms.
 */
export function buildAuthSASL(): Buffer {
  const mechanism = 'SCRAM-SHA-256';
  const mechBuf = Buffer.from(mechanism + '\0\0', 'utf-8'); // mechanism + double null terminator
  const len = 4 + 4 + mechBuf.length; // length + auth-type (10) + mechanisms
  const buf = Buffer.alloc(1 + len);
  buf[0] = 0x52; // 'R'
  buf.writeInt32BE(len, 1);
  buf.writeInt32BE(10, 5); // AuthenticationSASL = 10
  mechBuf.copy(buf, 9);
  return buf;
}

/**
 * Build AuthenticationSASLContinue message (server → client).
 * Contains the server-first-message.
 */
export function buildAuthSASLContinue(serverFirstMessage: string): Buffer {
  const data = Buffer.from(serverFirstMessage, 'utf-8');
  const len = 4 + 4 + data.length;
  const buf = Buffer.alloc(1 + len);
  buf[0] = 0x52; // 'R'
  buf.writeInt32BE(len, 1);
  buf.writeInt32BE(11, 5); // AuthenticationSASLContinue = 11
  data.copy(buf, 9);
  return buf;
}

/**
 * Build AuthenticationSASLFinal message (server → client).
 * Contains the server signature for mutual authentication.
 */
export function buildAuthSASLFinal(serverFinalMessage: string): Buffer {
  const data = Buffer.from(serverFinalMessage, 'utf-8');
  const len = 4 + 4 + data.length;
  const buf = Buffer.alloc(1 + len);
  buf[0] = 0x52; // 'R'
  buf.writeInt32BE(len, 1);
  buf.writeInt32BE(12, 5); // AuthenticationSASLFinal = 12
  data.copy(buf, 9);
  return buf;
}

/**
 * Parse SASLInitialResponse from the client.
 * Message type 'p' with mechanism name and initial response data.
 */
export function parseSASLInitialResponse(payload: Buffer): {
  mechanism: string;
  clientFirstMessage: string;
} {
  // mechanism name (null-terminated)
  const mechEnd = payload.indexOf(0);
  const mechanism = payload.toString('utf-8', 0, mechEnd);

  // 4-byte length of initial response following mechanism
  const responseLength = payload.readInt32BE(mechEnd + 1);
  const clientFirstMessage = payload.toString(
    'utf-8',
    mechEnd + 5,
    mechEnd + 5 + responseLength
  );

  return { mechanism, clientFirstMessage };
}

/**
 * Parse SASLResponse from the client.
 * This is the client-final-message.
 */
export function parseSASLResponse(payload: Buffer): string {
  return payload.toString('utf-8');
}

/**
 * Validate user credentials against config.
 * Returns true if the user exists and password matches (for trust mode, always true).
 */
export function validateCredentials(
  user: string,
  authConfig: AuthConfig
): { valid: boolean; password?: string } {
  if (authConfig.mode === 'trust') {
    return { valid: true };
  }

  if (!authConfig.users) {
    return { valid: false };
  }

  const password = authConfig.users[user];
  if (password === undefined) {
    return { valid: false };
  }

  return { valid: true, password };
}
