import { timingSafeEqual } from "node:crypto";
import { BridgeEnvelope, PREVIEW_MESSAGE_MAX_BYTES, PreviewBridgeResponse, type RpcParams } from "@suco/protocol";
import type { LocalAuth } from "../api/auth.ts";
import type { PreviewServer } from "../api/previewServer.ts";
import { Forbidden, type ViewAuthorizer } from "../api/view.ts";
import type { Orchestrator } from "../orchestration/orchestrator.ts";
import { CommandRejected } from "../orchestration/types.ts";
import { createAnnotation } from "./annotations.ts";
import { digestOf } from "./files.ts";
import { reference } from "./model.ts";

function bounded<T>(message: T): T {
  if (Buffer.byteLength(JSON.stringify(message)) > PREVIEW_MESSAGE_MAX_BYTES)
    throw new Forbidden("preview message too large");
  return message;
}

export function bridgeAction(
  host: Orchestrator,
  previews: PreviewServer,
  auth: LocalAuth,
  view: ViewAuthorizer,
  connectionId: string,
  input: RpcParams<"preview.bridgeAction">,
): PreviewBridgeResponse {
  bounded(input);
  const { origin, channelId, request } = BridgeEnvelope.parse(input);
  const { action, previewSessionId, requestId, nonce } = request;
  const channel = previews.channel(previewSessionId, view);
  const { session, nonceHash } = channel;
  if (
    channel.policyMode !== "bridged" ||
    session.allowedActions.length === 0 ||
    connectionId !== channel.connectionId ||
    channelId !== channel.channelId ||
    origin !== session.origin ||
    !timingSafeEqual(Buffer.from(digestOf(nonce), "hex"), Buffer.from(nonceHash, "hex")) ||
    !session.allowedActions.includes(action)
  )
    throw new Forbidden("invalid preview message");
  const authorize = () => {
    previews.channel(previewSessionId, view);
    auth.authorize(view, action === "read_manifest" ? ["read"] : ["read", "write"]);
  };
  authorize();
  const { artifactId, revisionId } = session;
  const store = host.resources;
  if (request.action === "read_manifest") {
    const revision = store.revision(artifactId, revisionId),
      manifest = store.manifest(revision.manifestId);
    const reply = bounded({ action: request.action, requestId, manifest });
    store.read(reference(store.artifact(artifactId), revision, manifest));
    authorize();
    return reply;
  }
  // The sandbox cannot address another command's receipt. Never journal proof material.
  const commandId = "suco:preview:" + digestOf(JSON.stringify([previewSessionId, requestId]));
  const { nonce: _nonce, ...payload } = request;
  const identity = host.identity(auth.commandActor(view), payload);
  const previous = host.rpcResult(commandId, identity);
  if (request.action === "annotate") {
    const { filePath, anchor, body } = request;
    // An annotation echoes the body plus server metadata. Refuse before committing it.
    const reply = (annotation: unknown) => bounded(PreviewBridgeResponse.parse({ action, requestId, annotation }));
    const annotation =
      previous ??
      createAnnotation(host, { commandId, artifactId, revisionId, filePath, anchor, body }, identity, authorize, reply);
    return reply(annotation);
  }
  if (request.expectedHeadRevisionId !== revisionId)
    throw new CommandRejected("revision_conflict", "preview revision changed");
  const ref =
    previous ??
    store.publish(
      { commandId, artifactId, expectedHeadRevisionId: revisionId, draft: request.draft },
      identity,
      "user",
      authorize,
    );
  return bounded(PreviewBridgeResponse.parse({ action, requestId, ref }));
}
