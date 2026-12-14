import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { ResourcePath, type HostIdentity, type PreviewGrant, type RpcParams } from "@suco/protocol";
import { digestOf } from "../resources/files.ts";
import { invalid, reference } from "../resources/model.ts";
import type { ResourceStore } from "../resources/store.ts";
import type { Database } from "../storage/db.ts";
import type { LocalAuth } from "./auth.ts";
import { Forbidden, type ViewAuthorizer } from "./view.ts";
import { guardedStream } from "./contentStream.ts";

const TTL = 10 * 60 * 1000;
const secret = () => randomBytes(32).toString("base64url");
type Session = PreviewGrant["session"];
export type PreviewChannel = {
  session: Session;
  connectionId: string;
  channelId: string;
  nonceHash: string;
  authVersion: number;
};
type Active = PreviewChannel & {
  server: Server;
  timer: NodeJS.Timeout;
  policy: string;
  entryPolicy: string;
  entryPath: string;
  framed: boolean;
};

const hashes = (values: string[]) =>
  values.map((h) => " 'sha256-" + Buffer.from(h, "hex").toString("base64") + "'").join("");

// Additional hashes apply to this session's verified entry document only. The second CSP
// intersects the first: even a matching SRI hash must never authorize an off-origin script.
function policy(frameOrigin?: string, scripts: string[] = [], styles: string[] = []) {
  const sameOriginOnly =
    scripts.length || styles.length ? ", script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'" : "";
  if (frameOrigin !== undefined) {
    const url = URL.parse(frameOrigin);
    if (
      !url ||
      url.origin !== frameOrigin ||
      !["https:", "http:"].includes(url.protocol) ||
      !/^https?:\/\/[a-zA-Z0-9.-]+(?::\d+)?$/.test(frameOrigin)
    )
      invalid("invalid frame origin");
  }
  return (
    [
      "sandbox allow-scripts allow-same-origin",
      "default-src 'none'",
      "connect-src 'none'",
      "form-action 'none'",
      "object-src 'none'",
      "base-uri 'none'",
      "child-src 'none'",
      "frame-src 'none'",
      "worker-src 'none'",
      "frame-ancestors " + (frameOrigin ?? "'none'"),
      "script-src 'self'" + hashes(scripts),
      "style-src 'self'" + hashes(styles),
      "img-src 'self'",
      "font-src 'self'",
    ].join("; ") + sameOriginOnly
  );
}
const types = new Set([
  "text/html",
  "text/css",
  "text/javascript",
  "application/javascript",
  "application/json",
  "text/plain",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "font/woff",
  "font/woff2",
]);
const media = (mime: string) => mime.split(";", 1)[0]!.trim().toLowerCase();

// A port belongs to exactly one live revision. Even two untrusted previews with identical paths
// cannot share script origins, storage or a URL namespace. No control routes or upgrade handler.
export class PreviewServer {
  readonly #db: Database;
  readonly #auth: LocalAuth;
  readonly #host: HostIdentity;
  readonly #store: ResourceStore;
  readonly #active = new Map<string, Active>();
  readonly #pending = new Set<Server>();
  readonly #off: () => void;
  #closed = false;
  constructor(db: Database, auth: LocalAuth, host: HostIdentity, store: ResourceStore) {
    this.#db = db;
    this.#auth = auth;
    this.#host = host;
    this.#store = store;
    db.prepare("UPDATE preview_sessions SET revoked_at=? WHERE revoked_at IS NULL AND host_instance_id<>?").run(
      auth.now(),
      host.hostInstanceId,
    );
    this.#off = auth.onInvalidated((id) => {
      for (const entry of this.#active.values()) if (entry.session.sessionId === id) this.#end(entry);
    });
  }
  async create(
    params: RpcParams<"preview.createSession">,
    view: ViewAuthorizer,
    connectionId: string,
  ): Promise<PreviewGrant> {
    const { artifactId, revisionId, allowedActions = ["read_manifest"], frameOrigin } = params;
    const csp = policy(frameOrigin);
    this.#auth.authorize(view, ["read"]);
    if (this.#closed || this.#active.size + this.#pending.size >= 128) throw new Forbidden("preview unavailable");
    const id = randomUUID();
    const server = createServer((req, res) => this.#serve(id, req, res));
    server.on("upgrade", (_req, socket) => socket.destroy());
    this.#pending.add(server);
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      if (this.#closed) throw new Forbidden("host closed");
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("preview bind failed");
      const origin = "http://127.0.0.1:" + addr.port;
      this.#auth.authorize(view, ["read"]);
      const a = this.#store.artifact(artifactId),
        r = this.#store.revision(artifactId, revisionId),
        m = this.#store.manifest(r.manifestId);
      const ref = reference(a, r, m);
      if (media(ref.mime) !== "text/html") invalid("preview requires an HTML entry");
      this.#store.read(ref);
      this.#auth.authorize(view, ["read"]);
      const now = this.#auth.now(),
        expiresAt = Math.min(now + TTL, view.session.expiresAt);
      const nonce = secret(),
        nonceHash = digestOf(nonce),
        channelId = secret();
      const session: Session = {
        id,
        environmentId: this.#host.environmentId,
        hostInstanceId: this.#host.hostInstanceId,
        sessionId: view.session.sessionId,
        actorId: digestOf(this.#auth.commandActor(view)),
        artifactId,
        revisionId,
        origin,
        allowedActions,
        expiresAt,
        revokedAt: null,
        createdAt: now,
      };
      this.#db
        .prepare("INSERT INTO preview_sessions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(
          id,
          session.environmentId,
          session.hostInstanceId,
          session.sessionId,
          session.actorId,
          artifactId,
          revisionId,
          origin,
          nonceHash,
          JSON.stringify(allowedActions),
          expiresAt,
          null,
          now,
        );
      const timer = setTimeout(() => {
        const active = this.#active.get(id);
        if (active) this.#end(active);
      }, expiresAt - now);
      timer.unref();
      this.#active.set(id, {
        session,
        server,
        timer,
        connectionId,
        channelId,
        nonceHash,
        authVersion: view.session.authVersion,
        policy: csp,
        entryPolicy: policy(frameOrigin, params.inlineScriptHashes, params.inlineStyleHashes),
        entryPath: m.entryPath,
        framed: !!frameOrigin,
      });
      return {
        session,
        nonce,
        channelId,
        entryUrl: origin + "/p/" + id + "/" + m.entryPath.split("/").map(encodeURIComponent).join("/"),
      };
    } catch (error) {
      server.close();
      server.closeAllConnections();
      throw error;
    } finally {
      this.#pending.delete(server);
    }
  }
  #valid(entry: Active) {
    const { session: s, authVersion } = entry;
    if (this.#closed || this.#active.get(s.id) !== entry || s.expiresAt <= this.#auth.now()) return false;
    const view = this.#auth.device(s.sessionId, authVersion);
    return (
      !!view?.allows("read") &&
      !!this.#db
        .prepare(`SELECT 1 FROM preview_sessions WHERE id=? AND environment_id=?
    AND host_instance_id=? AND session_id=? AND actor_id=? AND artifact_id=? AND revision_id=? AND origin=?
    AND revoked_at IS NULL AND expires_at>? AND nonce_hash=? AND allowed_actions_json=?`)
        .get(
          s.id,
          this.#host.environmentId,
          this.#host.hostInstanceId,
          s.sessionId,
          s.actorId,
          s.artifactId,
          s.revisionId,
          s.origin,
          this.#auth.now(),
          entry.nonceHash,
          JSON.stringify(s.allowedActions),
        )
    );
  }
  channel(id: string, view: ViewAuthorizer): PreviewChannel {
    const entry = this.#active.get(id);
    if (
      !entry ||
      entry.session.sessionId !== view.session.sessionId ||
      entry.authVersion !== view.session.authVersion ||
      !this.#valid(entry)
    )
      throw new Forbidden("inactive preview channel");
    return entry;
  }
  revoke(id: string, view: ViewAuthorizer) {
    this.#auth.authorize(view, ["read"]);
    const entry = this.#active.get(id);
    if (!entry) return;
    if (!view.allows("admin") && entry.session.actorId !== digestOf(this.#auth.commandActor(view)))
      throw new Forbidden("not preview owner");
    this.#end(entry);
  }
  #end(entry: Active) {
    this.#active.delete(entry.session.id);
    clearTimeout(entry.timer);
    entry.server.close();
    entry.server.closeAllConnections();
    this.#db
      .prepare("UPDATE preview_sessions SET revoked_at=? WHERE id=? AND revoked_at IS NULL")
      .run(this.#auth.now(), entry.session.id);
  }
  close() {
    this.#closed = true;
    this.#off();
    for (const entry of this.#active.values()) this.#end(entry);
    for (const server of this.#pending) server.closeAllConnections();
  }
  #serve(id: string, req: IncomingMessage, res: ServerResponse) {
    const entry = this.#active.get(id);
    const fail = (status: number, message: string) => {
      res.writeHead(status, { "content-type": "text/plain" });
      res.end(message);
    };
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Content-Security-Policy", entry?.policy ?? "default-src 'none'");
    if (
      !entry ||
      req.method !== "GET" ||
      "http://" + req.headers.host !== entry.session.origin ||
      (req.headers.origin !== undefined && req.headers.origin !== entry.session.origin)
    )
      return fail(403, "forbidden");
    // Static GET only. The bridge runs over the authenticated RPC connection.
    if (req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] ?? 0) !== 0) {
      res.setHeader("Connection", "close");
      return fail(413, "preview request body not allowed");
    }
    const prefix = "/p/" + id + "/";
    const raw = req.url?.split("?", 1)[0];
    if (!raw?.startsWith(prefix) || /%2f|%5c/i.test(raw)) return fail(404, "not found");
    let path;
    try {
      path = ResourcePath.parse(decodeURIComponent(raw.slice(prefix.length)));
    } catch {
      return fail(404, "invalid path");
    }
    const { session: s } = entry;
    try {
      if (!this.#valid(entry)) return fail(403, "inactive preview");
      const file = this.#store.revisionFile(s.artifactId, s.revisionId, path);
      if (!this.#valid(entry)) return fail(403, "inactive preview");
      const mime = media(file.mime);
      if (mime === "text/html") {
        // Browser documents must be sandboxed subframes of the declared ancestor. No direct
        // navigation, including clients without fetch metadata. Non-navigation reads only return bytes.
        const destination = req.headers["sec-fetch-dest"],
          mode = req.headers["sec-fetch-mode"];
        const frame = entry.framed && destination === "iframe" && mode === "navigate";
        const read =
          (destination === undefined || destination === "empty") && (mode === "cors" || mode === "same-origin");
        if (!frame && !read) return fail(403, "preview requires a trusted frame");
        if (path === entry.entryPath) res.setHeader("Content-Security-Policy", entry.entryPolicy);
      }
      res.setHeader("Content-Type", types.has(mime) ? mime : "application/octet-stream");
      res.setHeader("Content-Length", file.bytes.length);
      // Revocation closes every socket of this server, including responses blocked on backpressure.
      guardedStream(res, file.bytes, () => this.#valid(entry), s.expiresAt - this.#auth.now()).pipe(res);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "resource_invalid")
        return fail(404, "invalid resource");
      return fail(500, "missing or damaged resource");
    }
  }
}
