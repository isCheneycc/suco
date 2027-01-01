import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  type DeviceSession,
  type OrchestrationEvent,
  type OrchestrationSnapshot,
  type Scope,
  type SyncCursor,
  type ViewSnapshot,
  type Turn,
} from "@suco/protocol";
import { redactNativeIds } from "../harnesses/redact.ts";
import { type Database, transaction } from "../storage/db.ts";

export class Forbidden extends Error {}

/** The client projects turn state, but never needs a locator for the provider conversation. */
export const viewTurn = (turn: Turn, nativeIds?: Iterable<string>): Turn => ({
  ...turn,
  nativeTurnId: null,
  error: turn.error !== null && nativeIds ? redactNativeIds(turn.error, nativeIds) : turn.error,
});

/** All read grants cover this environment's conversations, pages, live state and images.
 * Global settings are a separate management view. Bump the rule version when the filter changes. */
export class ViewAuthorizer {
  readonly session: DeviceSession;
  readonly viewHash: string;
  readonly #nativeIdsOf?: (threadId: string) => Iterable<string>;

  constructor(session: DeviceSession, nativeIdsOf?: (threadId: string) => Iterable<string>) {
    this.session = session;
    this.#nativeIdsOf = nativeIdsOf;
    this.viewHash = createHash("sha256")
      .update(JSON.stringify(["view-v2", ...session.scopes.toSorted()]))
      .digest("hex");
  }

  allows(scope: Scope): boolean {
    return this.session.scopes.includes(scope);
  }

  require(scopes: readonly Scope[]): void {
    for (const scope of scopes) if (!this.allows(scope)) throw new Forbidden(`requires scope ${scope}`);
  }

  snapshot({ sequence: _sequence, settings, ...lists }: OrchestrationSnapshot): ViewSnapshot {
    this.require(["read"]);
    lists.activeTurns = lists.activeTurns.map((t) => viewTurn(t, this.#nativeIdsOf?.(t.threadId)));
    return this.allows("admin") ? { ...lists, settings } : lists;
  }

  get excludedType(): OrchestrationEvent["type"] | null {
    return this.allows("admin") ? null : "settings.changed";
  }

  event({ sequence: _sequence, ...event }: OrchestrationEvent) {
    this.require(["read"]);
    if (event.type === this.excludedType) return null;
    switch (event.type) {
      case "settings.changed":
        return { ...event, payload: { settings: event.payload.settings } };
      case "item.recorded":
        return { ...event, payload: { item: event.payload.item, physicalKeys: event.payload.physicalKeys } };
      case "files.turnCaptured":
        return {
          ...event,
          type: "files.ownershipChanged" as const,
          payload: {
            turnId: event.payload.set.turnId,
            workspaceId: event.payload.set.workspaceId,
            checkoutId: event.payload.set.checkoutId,
          },
        };
      case "thread.nativeBound":
        return null;
      case "thread.forked":
      case "thread.rolledBack":
        return { ...event, payload: { ...event.payload, conversations: [] } };
      case "thread.sideOpened":
        return {
          ...event,
          payload: {
            ...event.payload,
            anchor: {
              ...event.payload.anchor,
              mainNativeId: null,
              claudeMessageUuid: null,
              codexLastTurnId: null,
              nativeCut: null,
            },
          },
        };
      case "turn.started":
        return { ...event, payload: { ...event.payload, nativeTurnId: "", conversation: null } };
      case "turn.handoffDelivered":
        return { ...event, payload: { ...event.payload, conversation: "" } };
      case "turn.completed": {
        const error =
          event.payload.error !== null && this.#nativeIdsOf
            ? redactNativeIds(event.payload.error, this.#nativeIdsOf(event.payload.threadId))
            : event.payload.error;
        return { ...event, payload: { ...event.payload, error, nativeAnchor: null } };
      }
      case "turn.requested":
        return {
          ...event,
          payload: {
            ...event.payload,
            turn: viewTurn(event.payload.turn, this.#nativeIdsOf?.(event.payload.turn.threadId)),
          },
        };
      default:
        return event;
    }
  }
}

export const CURSOR_TTL_MS = 6 * 60 * 60 * 1000;

/** Encrypt the fixed-width cut before signing. A signed cleartext number would leak hidden counts. */
export class CursorCodec {
  readonly #key: Buffer;
  readonly #cipherKey: Buffer;
  readonly #now: () => number;

  constructor(db: Database, now: () => number) {
    this.#now = now;
    this.#key = transaction(db, () => {
      const row = db.prepare("SELECT value FROM host_meta WHERE key='cursor_hmac_key'").get();
      if (!row) {
        const key = randomBytes(32);
        db.prepare("INSERT INTO host_meta(key,value) VALUES ('cursor_hmac_key',?)").run(key.toString("hex"));
        return key;
      }
      if (typeof row.value !== "string" || !/^[0-9a-f]{64}$/.test(row.value)) throw new Error("invalid cursor key");
      return Buffer.from(row.value, "hex");
    });
    this.#cipherKey = createHmac("sha256", this.#key).update("suco-cursor-encryption-v1").digest();
  }

  #sign(view: ViewAuthorizer, protocol: number, bytes: Buffer): Buffer {
    const { environmentId, sessionId, subjectId, authVersion } = view.session;
    return createHmac("sha256", this.#key)
      .update(JSON.stringify([environmentId, sessionId, subjectId, authVersion, view.viewHash, protocol]))
      .update(bytes)
      .digest();
  }

  issue(view: ViewAuthorizer, protocol: number, sequence: number): SyncCursor {
    const iv = randomBytes(16);
    const clear = Buffer.alloc(16);
    clear.writeBigUInt64BE(BigInt(sequence));
    clear.writeBigUInt64BE(BigInt(this.#now() + CURSOR_TTL_MS), 8);
    const cipher = createCipheriv("aes-256-ctr", this.#cipherKey, iv);
    const bytes = Buffer.concat([iv, cipher.update(clear), cipher.final()]);
    return Buffer.concat([bytes, this.#sign(view, protocol, bytes)]).toString("base64url");
  }

  read(view: ViewAuthorizer, protocol: number, cursor: SyncCursor): number | null {
    const raw = Buffer.from(cursor, "base64url");
    if (raw.length !== 64 || raw.toString("base64url") !== cursor) return null;
    const bytes = raw.subarray(0, 32);
    if (!timingSafeEqual(raw.subarray(32), this.#sign(view, protocol, bytes))) return null;
    const decipher = createDecipheriv("aes-256-ctr", this.#cipherKey, bytes.subarray(0, 16));
    const clear = Buffer.concat([decipher.update(bytes.subarray(16)), decipher.final()]);
    return Number(clear.readBigUInt64BE(8)) > this.#now() ? Number(clear.readBigUInt64BE()) : null;
  }
}
