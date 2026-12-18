import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import {
  ATTACHMENT_MAX_BYTES,
  ContentTarget,
  RESOURCES_PATH,
  type HostIdentity,
  type HttpError,
  READINESS_CHALLENGE_MAX_LENGTH,
  READINESS_PATH,
  type ReadinessResponse,
  SESSION_PATH,
  SessionRequest,
  PairRequest,
  PAIR_PATH,
  type TicketResponse,
  WS_TICKET_PATH,
} from "@suco/protocol";
import { guardedStream } from "./contentStream.ts";
import type { IncomingMessage } from "node:http";
import { AttachmentTooLarge, safeName } from "../resources/files.ts";
import type { ResourceStore } from "../resources/store.ts";
import { ViewAuthorizer, Forbidden } from "./view.ts";
import type { LocalAuth } from "./auth.ts";

/** First port tried; the Host walks upward from here to the first free one. */
export const BASE_PORT = 47100;
const MAX_PORT_ATTEMPTS = 100;

/**
 * DNS-rebinding and browser guard for HTTP and WebSocket upgrades: the Host header must name loopback with our
 * own port, and there must be no Origin (the native client sends none; any web page does).
 */
export function isTrustedRequest(req: IncomingMessage, port: number): boolean {
  const host = req.headers.host;
  return (host === `127.0.0.1:${port}` || host === `localhost:${port}`) && req.headers.origin === undefined;
}

const fail = (reply: FastifyReply, status: number, code: string, message: string) =>
  reply
    .code(status)
    .header("cache-control", "no-store")
    .send({ code, message } satisfies HttpError);

const bearer = (header: string | undefined) => (header?.startsWith("Bearer ") ? header.slice(7) : "");

/**
 * The Host's HTTP surface: the auth handshake, resource uploads and controlled reads. Everything else runs over the WebSocket.
 */
export function createHostServer(
  auth: LocalAuth,
  port: () => number,
  resources?: ResourceStore,
  identity?: HostIdentity,
): FastifyInstance {
  // Fastify's own logger stays off: Host logs go to stderr, stdout carries only the ready line.
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024, forceCloseConnections: true });

  app.addHook("onRequest", async (req, reply) => {
    reply.header("x-content-type-options", "nosniff");
    if (!isTrustedRequest(req.raw, port())) return fail(reply, 403, "forbidden_origin", "untrusted Host or Origin");
    reply.header("cache-control", "no-store");
  });

  app.setErrorHandler((error: { statusCode?: number; message?: string }, _req, reply) => {
    const status = error.statusCode && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
    return fail(reply, status, status === 500 ? "internal" : "bad_request", error.message ?? "error");
  });
  app.setNotFoundHandler((_req, reply) => fail(reply, 404, "not_found", "not found"));

  if (identity)
    app.get<{ Querystring: { challenge?: string } }>(READINESS_PATH, async (req, reply) => {
      const challenge = req.query.challenge ?? "";
      if (typeof challenge !== "string" || !challenge || challenge.length > READINESS_CHALLENGE_MAX_LENGTH) {
        return fail(reply, 400, "bad_challenge", `challenge must be 1–${READINESS_CHALLENGE_MAX_LENGTH} characters`);
      }
      return { proof: auth.readinessProof(challenge, identity) } satisfies ReadinessResponse;
    });

  app.post(SESSION_PATH, async (req, reply) => {
    const parsed = SessionRequest.safeParse(req.body);
    if (!parsed.success || !auth.verifyBootstrapToken(parsed.data.bootstrapToken)) {
      return fail(reply, 401, "bad_bootstrap", "invalid bootstrap token");
    }
    return auth.createSession();
  });

  app.post(PAIR_PATH, async (req, reply) => {
    const parsed = PairRequest.safeParse(req.body);
    const session = parsed.success && auth.pair(parsed.data);
    return session || fail(reply, 401, "bad_pairing", "invalid or unavailable pairing code");
  });

  app.post(WS_TICKET_PATH, async (req, reply) => {
    const token = bearer(req.headers.authorization);
    const session = auth.session(token);
    if (!session && auth.expired(token)) return fail(reply, 401, "session_expired", "expired session");
    if (!session) return fail(reply, 401, "bad_session", "missing or expired session");
    return auth.createTicket(session) satisfies TicketResponse;
  });

  if (resources) {
    app.get<{ Querystring: { ticket?: string; target?: string } }>(`${RESOURCES_PATH}/content`, async (req, reply) => {
      reply
        .header("content-security-policy", "sandbox; default-src 'none'; script-src 'none'")
        .header("referrer-policy", "no-referrer");
      const { ticket, target } = req.query;
      let access;
      if (typeof ticket === "string" && Object.keys(req.query).length === 1 && !req.headers.authorization) {
        access = auth.readGrant(ticket);
      } else if (ticket === undefined && typeof target === "string") {
        const session = auth.session(bearer(req.headers.authorization));
        if (session) {
          try {
            access = {
              view: new ViewAuthorizer(session),
              expiresAt: session.expiresAt,
              target: ContentTarget.parse(JSON.parse(target)),
            };
          } catch {
            return fail(reply, 400, "bad_request", "invalid target");
          }
        }
      }
      if (!access) return fail(reply, 401, "bad_session", "missing or expired content grant");
      const { view, expiresAt, target: request } = access;
      if (!view.allows("read")) return fail(reply, 403, "forbidden", "requires scope read");
      if (request.ref.environmentId !== view.session.environmentId)
        return fail(reply, 404, "not_found", "unknown environment");
      let file;
      try {
        file = resources.content(request, ticket ? auth.commandActor(view) : undefined);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "resource_invalid")
          return fail(reply, 404, "not_found", error.message);
        return fail(reply, 500, "resource_invalid", "missing or damaged resource");
      }
      // Staging uses the resource store's wall clock, independently of the auth clock.
      const stagedUntil = file.stagedUntil ?? Infinity;
      const remaining = () => Math.min(expiresAt - auth.now(), stagedUntil - Date.now());
      const valid = () =>
        remaining() > 0 && !!auth.device(view.session.sessionId, view.session.authVersion)?.allows("read");
      if (!valid()) return fail(reply, 401, "bad_session", "session changed");
      if (request.purpose === "download") {
        const name = safeName(file.name).replace(/[^a-zA-Z0-9._ -]/g, "_");
        reply
          .header("content-disposition", `attachment; filename="${name}"`)
          .header("content-type", "application/octet-stream");
      } else reply.header("content-type", file.mime);
      const stream = guardedStream(reply.raw, file.bytes, valid, remaining(), (stop) =>
        auth.onInvalidated((id) => {
          if (id === view.session.sessionId) stop();
        }),
      );
      return reply.header("content-length", file.bytes.length).send(stream);
    });
    // Raw bytes only on this route; the others keep Fastify's JSON parsing and its small body limit.
    void app.register(async (scope) => {
      // Before the body is read: a request without a writing session never gets a buffer.
      const grants = new WeakMap<object, ViewAuthorizer>();
      scope.addHook("onRequest", async (req, reply) => {
        const session = auth.session(bearer(req.headers.authorization));
        if (!session) return fail(reply, 401, "bad_session", "missing or expired session");
        const view = new ViewAuthorizer(session);
        grants.set(req, view);
        if (!view.allows("write") || ((req.query as { target?: string }).target === "artifact" && !view.allows("read")))
          return fail(reply, 403, "forbidden", "this session may not write");
      });
      scope.addContentTypeParser(
        "application/octet-stream",
        { parseAs: "buffer", bodyLimit: ATTACHMENT_MAX_BYTES },
        (_req, body, done) => done(null, body),
      );
      scope.post<{ Querystring: { name?: string; mime?: string; target?: string }; Body: Buffer }>(
        RESOURCES_PATH,
        { bodyLimit: ATTACHMENT_MAX_BYTES },
        async (req, reply) => {
          if (!Buffer.isBuffer(req.body)) {
            return fail(reply, 415, "bad_content_type", "send the file as application/octet-stream");
          }
          try {
            const view = grants.get(req)!;
            const check = () => {
              auth.authorize(view, ["write"]);
              if (reply.raw.destroyed || req.raw.aborted) throw new Error("upload interrupted");
            };
            check();
            if (req.query.target === "artifact") {
              const authorize = () => {
                check();
                auth.authorize(view, ["read", "write"]);
              };
              authorize();
              return resources.stageArtifact(req.body, auth.commandActor(view), authorize);
            }
            if (req.query.target !== undefined) return fail(reply, 400, "bad_request", "invalid upload target");
            const attachment = await resources.save(
              req.query.name ?? "",
              req.query.mime ?? "",
              req.body,
              check,
              auth.commandActor(view),
            );
            check();
            return attachment;
          } catch (error) {
            if (error instanceof Forbidden) return fail(reply, 401, "bad_session", "session changed");
            if (error instanceof AttachmentTooLarge) return fail(reply, 413, "too_large", error.message);
            throw error;
          }
        },
      );
    });
  }

  return app;
}

/** Binds 127.0.0.1 only, on the first free port at or above `basePort`. Resolves with the bound port. */
export async function listenOnFreePort(app: FastifyInstance, basePort = BASE_PORT): Promise<number> {
  for (let port = basePort; port < basePort + MAX_PORT_ATTEMPTS; port++) {
    try {
      await app.listen({ host: "127.0.0.1", port });
      return port;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    }
  }
  throw new Error(`no free port in ${basePort}–${basePort + MAX_PORT_ATTEMPTS - 1}`);
}
