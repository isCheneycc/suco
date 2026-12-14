import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  BOOTSTRAP_TOKEN_PREFIX,
  BOOTSTRAP_WINDOW_MS,
  DeviceSession,
  ContentTarget,
  type HostIdentity,
  type PairingOptions,
  type PairRequest,
  readinessMessage,
  Scope,
  Scopes,
  type SessionResponse,
  type TicketResponse,
  WS_TICKET_TTL_MS,
} from "@suco/protocol";
import { type Database, environmentId, openDatabase, transaction } from "../storage/db.ts";
import { CursorCodec, Forbidden, ViewAuthorizer } from "./view.ts";

export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const MAX_PAIR_ATTEMPTS = 5;

export const hmacHex = (secret: string, message: string) => createHmac("sha256", secret).update(message).digest("hex");

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const newToken = () => randomBytes(32).toString("base64url");
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

const fields = `session_id AS sessionId, subject_id AS subjectId, device_id AS deviceId, device_name AS deviceName,
  environment_id AS environmentId, scopes, auth_version AS authVersion, created_at AS createdAt,
  expires_at AS expiresAt, revoked_at AS revokedAt, last_seen_at AS lastSeenAt`;
function decode(row: Record<string, unknown>): DeviceSession {
  return DeviceSession.parse({ ...row, scopes: JSON.parse(String(row.scopes)) });
}

/** Bootstrap secret and one-shot tickets are process-local. The database owns device grants. */
export class LocalAuth {
  readonly #secret: string;
  readonly #now: () => number;
  readonly #db: Database;
  readonly #environment: string;
  readonly cursors: CursorCodec;
  readonly #tickets = new Map<string, { sessionId: string; authVersion: number; expiresAt: number }>();
  // Process-local capabilities. The target is held here, never supplied again by the URL.
  readonly #reads = new Map<
    string,
    { target: ContentTarget; sessionId: string; authVersion: number; expiresAt: number }
  >();
  readonly #listeners = new Set<(sessionId: string) => void>();

  constructor(secret: string, now: () => number = Date.now, db: Database = openDatabase(":memory:")) {
    this.#secret = secret;
    this.#now = now;
    this.#db = db;
    this.#environment = environmentId(db);
    this.cursors = new CursorCodec(db, now);
  }

  now(): number {
    return this.#now();
  }

  readinessProof(challenge: string, identity: HostIdentity): string {
    return hmacHex(this.#secret, readinessMessage(challenge, identity));
  }

  verifyBootstrapToken(token: string): boolean {
    const window = Math.floor(this.#now() / BOOTSTRAP_WINDOW_MS);
    return [window - 1, window, window + 1].some((w) =>
      safeEqual(hmacHex(this.#secret, `${BOOTSTRAP_TOKEN_PREFIX}${w}`), token),
    );
  }

  createSession(): SessionResponse {
    return this.#issue("local", "local", "Local", Scope.options, true);
  }

  #issue(subjectId: string, deviceId: string, deviceName: string, scopes: Scope[], bootstrap = false): SessionResponse {
    const sessionId = randomUUID();
    const sessionToken = newToken();

    const now = this.now();
    const expiresAt = now + SESSION_TTL_MS;
    this.#db
      .prepare(`INSERT INTO device_sessions
      (session_id,subject_id,device_id,device_name,environment_id,scopes,auth_version,token_hash,attachment_token_hash,
       created_at,expires_at,last_seen_at,is_bootstrap) VALUES (?,?,?,?,?,?,1,?,?,?,?,?,?)`)
      .run(
        sessionId,
        subjectId,
        deviceId,
        deviceName,
        this.#environment,
        JSON.stringify(scopes),
        hash(sessionToken),
        // Migration 30 requires a unique 64-character value. This public id digest is never a credential.
        hash(sessionId),
        now,
        expiresAt,
        now,
        Number(bootstrap),
      );
    return {
      sessionId,
      environmentId: this.#environment,
      scopes,
      authVersion: 1,
      expiresAt,
      sessionToken,
    };
  }

  // A paired client can choose a device name and say "desktop" in hello. Neither establishes locality.
  isBootstrap(view: ViewAuthorizer): boolean {
    const { sessionId, authVersion } = view.session;
    return !!this.#db
      .prepare(`SELECT 1 FROM device_sessions WHERE session_id=? AND environment_id=?
      AND auth_version=? AND is_bootstrap=1 AND revoked_at IS NULL AND expires_at>?`)
      .get(sessionId, this.#environment, authVersion, this.now());
  }

  /** Only a verified launcher can mint a renewable local identity. Pairing names are self-reported. */
  commandActor(view: ViewAuthorizer): string {
    const { sessionId, subjectId, deviceId } = view.session;
    const grant = this.#db
      .prepare("SELECT is_bootstrap FROM device_sessions WHERE session_id=? AND environment_id=?")
      .get(sessionId, this.#environment);
    if (!grant) throw new Forbidden("unknown session");
    if (!grant.is_bootstrap) return JSON.stringify(["paired", subjectId, deviceId, sessionId]);
    const epoch = this.#db.prepare("SELECT value FROM host_meta WHERE key='clear_epoch'").get()?.value ?? null;
    return JSON.stringify(["bootstrap", subjectId, deviceId, epoch]);
  }

  createPairing({ subjectId, scopes, ttlMs }: PairingOptions) {
    const id = randomUUID();
    const pairingCode = `${id}.${newToken()}`;
    const now = this.now();
    const expiresAt = now + ttlMs;
    this.#db
      .prepare(`INSERT INTO pairing_codes
      (pairing_id,code_hash,subject_id,scopes,environment_id,created_at,expires_at) VALUES (?,?,?,?,?,?,?)`)
      .run(id, hash(pairingCode), subjectId, JSON.stringify(scopes), this.#environment, now, expiresAt);
    return { pairingCode, expiresAt };
  }

  pair({ pairingCode, deviceId, deviceName }: PairRequest): SessionResponse | undefined {
    // A public locator lets us count a wrong secret against exactly one grant.
    const id = pairingCode.split(".", 1)[0]!;
    return transaction(this.#db, () => {
      const now = this.now();
      const grant = this.#db
        .prepare(`SELECT code_hash,subject_id,scopes FROM pairing_codes
        WHERE pairing_id=? AND environment_id=? AND revoked_at IS NULL AND consumed_at IS NULL AND expires_at>? AND attempts<?`)
        .get(id, this.#environment, now, MAX_PAIR_ATTEMPTS);
      if (!grant) return undefined;
      if (!safeEqual(hash(pairingCode), String(grant.code_hash))) {
        this.#db.prepare("UPDATE pairing_codes SET attempts=attempts+1 WHERE pairing_id=?").run(id);
        return undefined;
      }
      this.#db.prepare("UPDATE pairing_codes SET consumed_at=? WHERE pairing_id=?").run(now, id);
      return this.#issue(
        String(grant.subject_id),
        deviceId,
        deviceName,
        Scopes.parse(JSON.parse(String(grant.scopes))),
      );
    });
  }

  listSessions(): DeviceSession[] {
    return this.#db
      .prepare(`SELECT ${fields} FROM device_sessions WHERE environment_id=? ORDER BY created_at DESC`)
      .all(this.#environment)
      .map(decode);
  }

  onInvalidated(listener: (sessionId: string) => void) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #invalidate(id: string) {
    for (const [key, grant] of this.#reads) if (grant.sessionId === id) this.#reads.delete(key);
    for (const listener of this.#listeners) listener(id);
  }

  /** Called in the environment clear transaction. Publish invalidations only after COMMIT. */
  revokeEnvironment(): () => void {
    const now = this.now();
    const rows = this.#db
      .prepare(
        "UPDATE device_sessions SET revoked_at=? WHERE environment_id=? AND revoked_at IS NULL RETURNING session_id",
      )
      .all(now, this.#environment);
    this.#db
      .prepare("UPDATE pairing_codes SET revoked_at=? WHERE environment_id=? AND revoked_at IS NULL")
      .run(now, this.#environment);
    return () => {
      this.#tickets.clear();
      for (const row of rows) this.#invalidate(String(row.session_id));
    };
  }

  revokeSession(id: string): boolean {
    const { changes } = this.#db
      .prepare(`UPDATE device_sessions SET revoked_at=coalesce(revoked_at,?)
      WHERE session_id=? AND environment_id=?`)
      .run(this.now(), id, this.#environment);
    if (changes) this.#invalidate(id);
    return Boolean(changes);
  }

  updateSessionScopes(id: string, scopes: Scope[]): DeviceSession | undefined {
    const row = this.#db
      .prepare(`UPDATE device_sessions SET scopes=?,auth_version=auth_version+1
      WHERE session_id=? AND environment_id=? AND revoked_at IS NULL AND expires_at>? RETURNING ${fields}`)
      .get(JSON.stringify(scopes), id, this.#environment, this.now());
    if (!row) return undefined;
    this.#invalidate(id);
    return decode(row);
  }

  #active(field: "token_hash" | "session_id", value: string) {
    const row = this.#db
      .prepare(`SELECT ${fields} FROM device_sessions WHERE ${field}=? AND environment_id=?
      AND revoked_at IS NULL AND expires_at>?`)
      .get(value, this.#environment, this.now());
    return row && decode(row);
  }

  session(token: string) {
    return this.#active("token_hash", hash(token));
  }

  expired(token: string): boolean {
    // Only an expired, otherwise unchanged bootstrap grant may renew automatically.
    return !!this.#db
      .prepare(`SELECT 1 FROM device_sessions WHERE token_hash=? AND environment_id=?
      AND revoked_at IS NULL AND is_bootstrap=1 AND auth_version=1 AND expires_at<=?`)
      .get(hash(token), this.#environment, this.now());
  }

  device(id: string, version: number) {
    const session = this.#active("session_id", id);
    return session?.authVersion === version ? new ViewAuthorizer(session) : undefined;
  }

  grantRead(view: ViewAuthorizer, target: ContentTarget) {
    this.authorize(view, ["read"]);
    if (target.ref.environmentId !== this.#environment) throw new Forbidden("wrong environment");
    const { sessionId, authVersion } = view.session;
    const now = this.now();
    for (const [key, grant] of this.#reads) if (grant.expiresAt <= now) this.#reads.delete(key);
    if (this.#reads.size >= 8192) throw new Forbidden("too many outstanding reads");
    const ticket = newToken(),
      expiresAt = Math.min(now + 60000, view.session.expiresAt);
    this.#reads.set(hash(ticket), { target: ContentTarget.parse(target), sessionId, authVersion, expiresAt });
    return { ticket, expiresAt };
  }

  readGrant(ticket: string) {
    const grant = this.#reads.get(hash(ticket));
    if (!grant || grant.expiresAt <= this.now()) return;
    const view = this.device(grant.sessionId, grant.authVersion);
    return view && { view, target: grant.target, expiresAt: grant.expiresAt };
  }

  current(view: ViewAuthorizer): boolean {
    const { sessionId, authVersion } = view.session;
    return !!this.#db
      .prepare(`SELECT 1 FROM device_sessions WHERE session_id=? AND environment_id=? AND auth_version=?
      AND revoked_at IS NULL AND expires_at>?`)
      .get(sessionId, this.#environment, authVersion, this.now());
  }

  authorize(view: ViewAuthorizer, scopes: readonly Scope[]) {
    if (!this.current(view)) throw new Forbidden("session no longer valid");
    view.require(scopes);
  }

  createTicket(session: DeviceSession): TicketResponse {
    const now = this.now();
    for (const [ticket, entry] of this.#tickets) if (entry.expiresAt <= now) this.#tickets.delete(ticket);
    const ticket = newToken();
    const expiresAt = now + WS_TICKET_TTL_MS;
    const { authVersion, sessionId } = session;
    this.#tickets.set(ticket, { sessionId, authVersion, expiresAt });
    this.#db.prepare("UPDATE device_sessions SET last_seen_at=? WHERE session_id=?").run(now, sessionId);
    return { ticket, expiresAt, authVersion };
  }

  consumeTicket(ticket: string): DeviceSession | undefined {
    const entry = this.#tickets.get(ticket);
    this.#tickets.delete(ticket);
    if (!entry || entry.expiresAt <= this.now()) return undefined;
    const session = this.#active("session_id", entry.sessionId);
    return session?.authVersion === entry.authVersion ? session : undefined;
  }
}
