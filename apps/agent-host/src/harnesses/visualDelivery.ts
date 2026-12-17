import { assetIdentityOf, formatAssetUri, resourceName, type ResourceRef } from "@suco/protocol";
import type { AuthorizedAsset } from "../resources/assets.ts";
import { IMAGE_MAX_BYTES } from "../resources/files.ts";
import type { ResourceStore } from "../resources/store.ts";
import type { TurnAttachment } from "./contract.ts";

export class SucoMcpToolOutput {
  readonly content: { type: "image"; data: string; mimeType: string }[];
  constructor(data: Buffer, mimeType: string) {
    this.content = [{ type: "image", data: data.toString("base64"), mimeType }];
  }
}
type Context = { threadId: string; nativeThreadId: string; images?: boolean };
export interface VisualDeliveryPort {
  attachment(ref: ResourceRef): TurnAttachment;
  view(asset: AuthorizedAsset, ctx: Context): SucoMcpToolOutput | { uri: string; status: string; localPath?: string };
}
function inline(mime: string, size: number) {
  return ["image/png", "image/gif", "image/jpeg", "image/webp"].includes(mime) && size <= IMAGE_MAX_BYTES;
}
export class VisualDelivery implements VisualDeliveryPort {
  readonly #store: ResourceStore;
  readonly #sent = new Set<string>();
  constructor(store: ResourceStore) {
    this.#store = store;
  }
  attachment(ref: ResourceRef): TurnAttachment {
    return {
      kind: inline(ref.mime, ref.size) ? "image" : "file",
      mime: ref.mime,
      name: resourceName(ref),
      ...this.#store.materialize(ref),
    };
  }
  view({ ref, mime }: AuthorizedAsset, ctx: Context) {
    const uri = formatAssetUri(ref);
    const key = JSON.stringify([ctx.threadId, ctx.nativeThreadId, assetIdentityOf(ref)]);
    if (this.#sent.has(key)) return { uri, status: "already_in_context" };
    const file = this.#store.content({ ref, purpose: "image" });
    if (!inline(mime, file.bytes.length) || ctx.images === false) {
      const localPath = this.#store.pathOf(ref);
      return { uri, status: "file", localPath };
    }
    if (this.#sent.size >= 2048) this.#sent.delete(this.#sent.values().next().value!);
    this.#sent.add(key);
    return new SucoMcpToolOutput(file.bytes, mime);
  }
}
