// A connection's identity outlives a socket or Host process. Transport credentials stay in memory.
import {
  type ClientMessage,
  EnvironmentId,
  type HostReady,
  negotiateProtocol,
  type SessionResponse,
  SUPPORTED_PROTOCOLS,
  type Welcome,
} from "@suco/protocol/client";
import { CLIENT_STORAGE, readStorageEnvelope, serializeVersionedPayload } from "../stores/clientStorage.ts";

export type ConnectionTarget =
  | { mode: "hosted"; environmentId?: string }
  | {
      mode: "daemon";
      host: "127.0.0.1";
      port: number;
      environmentId: string;
      openSession: () => Promise<SessionResponse>;
    };

export type HandshakeFailure =
  | "session_revoked"
  | "launch"
  | "environment_mismatch"
  | "client_too_old"
  | "host_too_old"
  | "protocol";

// Same device storage and lifetime as the desktop's drafts. Never reset it on Host restart or data-dir change.
export const HOSTED_ENVIRONMENT_KEY = CLIENT_STORAGE.hostedEnvironment.key;
interface BindingStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

export class EnvironmentBinding {
  readonly #storage?: BindingStorage;
  #persisted = false;
  #pendingPersist = false;
  #storageState: "unchecked" | "missing" | "loaded" | "error" = "unchecked";
  readonly #mode: ConnectionTarget["mode"];
  #environmentId: string | undefined;

  constructor(target: ConnectionTarget, storage?: BindingStorage) {
    if (target.mode === "hosted") this.#storage = storage;
    this.#mode = target.mode;
    this.#environmentId = target.environmentId;
  }

  get environmentId(): string | undefined {
    return this.#environmentId;
  }

  async checkLaunch(ready: HostReady, pid: number): Promise<HandshakeFailure | null> {
    if (this.#mode !== "hosted" || ready.mode !== "hosted" || ready.pid !== pid) return "launch";
    const protocol = negotiateProtocol(SUPPORTED_PROTOCOLS, ready);
    if (typeof protocol !== "number") return protocol;
    if (this.#storage) {
      const read = await readStorageEnvelope(this.#storage, CLIENT_STORAGE.hostedEnvironment);
      if (read.status === "read_error") {
        this.#storageState = "error";
        throw read.error instanceof Error ? read.error : new Error(read.message);
      }
      if (read.status === "unsupported_version") {
        this.#storageState = "error";
        throw new Error(
          `unsupported hosted environment binding schemaVersion ${read.found} (expected ${read.supported})`,
        );
      }
      if (read.status === "invalid_format") {
        this.#storageState = "error";
        throw new Error(`invalid hosted environment binding (${read.reason})`);
      }
      if (read.status === "missing") {
        this.#storageState = "missing";
        this.#persisted = false;
      } else {
        const parsedId = EnvironmentId.safeParse(read.payload.environmentId);
        if (!parsedId.success) {
          this.#storageState = "error";
          throw new Error("invalid hosted environment binding environmentId");
        }
        if (this.#environmentId !== undefined && parsedId.data !== this.#environmentId) return "environment_mismatch";
        this.#environmentId = parsedId.data;
        this.#storageState = "loaded";
        // In NSH 0.12+, `Storage.setItem` keeps the written value in memory even when flushing to disk rejects.
        // Never treat reading back our own unconfirmed write as persisted until a subsequent `setItem` settles.
        this.#persisted = !this.#pendingPersist;
      }
    }
    if (this.#environmentId !== undefined && ready.environmentId !== this.#environmentId) return "environment_mismatch";
    return null;
  }

  hello(ready: HostReady): ClientMessage {
    return {
      type: "hello",
      ...SUPPORTED_PROTOCOLS,
      expectedEnvironmentId: this.#environmentId ?? ready.environmentId,
      clientPlatform: "desktop",
    };
  }

  /** Only an authenticated welcome may establish the anchor. Verify before resuming any subscriptions or writes. */
  async accept(ready: HostReady, welcome: Welcome): Promise<HandshakeFailure | null> {
    if (
      welcome.environmentId !== ready.environmentId ||
      (this.#environmentId !== undefined && welcome.environmentId !== this.#environmentId)
    )
      return "environment_mismatch";
    if (
      welcome.hostInstanceId !== ready.hostInstanceId ||
      welcome.hostPid !== ready.pid ||
      welcome.mode !== this.#mode ||
      welcome.mode !== ready.mode
    )
      return "launch";
    const selected = negotiateProtocol(SUPPORTED_PROTOCOLS, ready);
    if (typeof selected !== "number") return selected;
    if (welcome.protocolVersion !== selected || !welcome.capabilities.streams.orchestration) return "protocol";
    const canPersist = this.#storageState === "missing" || (this.#pendingPersist && this.#storageState === "loaded");
    if (this.#storage && !this.#persisted && !canPersist) {
      throw new Error(`cannot persist hosted environment binding from state "${this.#storageState}"`);
    }
    // Pin in memory before yielding so another launch during a slow write cannot claim another environment.
    this.#environmentId = welcome.environmentId;
    if (this.#storage && !this.#persisted) {
      this.#pendingPersist = true;
      await this.#storage.setItem(
        HOSTED_ENVIRONMENT_KEY,
        serializeVersionedPayload(CLIENT_STORAGE.hostedEnvironment.version, {
          environmentId: welcome.environmentId,
        }),
      );
      this.#pendingPersist = false;
      this.#persisted = true;
      this.#storageState = "loaded";
    }
    return null;
  }
}
