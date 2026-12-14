// A connection's identity outlives a socket or Host process. Transport credentials stay in memory.
import {
  type ClientMessage,
  EnvironmentId,
  type HostReady,
  negotiateProtocol,
  type SessionResponse,
  SUPPORTED_PROTOCOLS,
  type Welcome,
} from "@suco/protocol";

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
const HOSTED_ENVIRONMENT_KEY = "suco.hostedEnvironment.v2";
interface BindingStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

export class EnvironmentBinding {
  readonly #storage?: BindingStorage;
  #persisted = false;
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
      const saved = await this.#storage.getItem(HOSTED_ENVIRONMENT_KEY);
      if (saved !== null) {
        const id = EnvironmentId.parse(saved);
        if (this.#environmentId !== undefined && id !== this.#environmentId) return "environment_mismatch";
        this.#environmentId = id;
      }
      this.#persisted = saved !== null;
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
    // Pin in memory before yielding so another launch during a slow write cannot claim another environment.
    this.#environmentId = welcome.environmentId;
    if (this.#storage && !this.#persisted) {
      await this.#storage.setItem(HOSTED_ENVIRONMENT_KEY, welcome.environmentId);
      this.#persisted = true;
    }
    return null;
  }
}
