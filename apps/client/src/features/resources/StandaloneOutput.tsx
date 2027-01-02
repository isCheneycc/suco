import { View } from "nsh";
import { resourceName, type ResourceRef } from "@suco/protocol/client";
import { isSupportedImageMime } from "@suco/shared";
import { PressSurface, TooltipText } from "../../components/index.ts";
import { readingFont } from "../../platform/fonts.ts";
import { formatResourceSubtitle, resourceMetaPath } from "../../stores/filePresentation.ts";
import { INLINE_IMAGE_MAX_HEIGHT } from "../session/imagePreviewLayout.ts";
import { ImageThumb, type PreviewOrigin } from "../session/Images.tsx";
import { openAttachment } from "../workbench/openFile.ts";
import type { ResourceTarget } from "./executor.ts";
import { OutputActions, OutputLabel } from "./OutputLabel.tsx";
import { outputVersion } from "./outputs.ts";
import { openResourceContextMenu } from "./ResourceActionMenu.tsx";

/**
 * Standalone artifact/file output shared by resolved non-chip `MarkdownAsset` references and `TurnDeliveriesBar`.
 * Renders supported images inline as responsive `ImageThumb` cards and all other outputs (including unsupported
 * image MIME types) as standard interactive file rows.
 */
// Keep the JSX prop named `resource` (never `ref`): NSH compiles `ref={obj.prop}` as an element ref setter.
export function StandaloneOutput(props: {
  /** Thread owning Workbench navigation, pinning, and session-scoped version lookup. */
  threadId: string;
  /** Thread owning image reads and thumbnail cache invalidation (may differ from `threadId` in delegated Markdown). */
  imageThreadId: string | undefined;
  resource: ResourceRef;
  title?: string;
  filePath?: string;
  mime?: string;
  live?: ResourceTarget["live"];
  ticketUrl?: string;
  ticketExpiresAt?: number;
  /** When set, renders a supported image as a fixed-aspect responsive grid tile instead of a standalone proportional card. */
  imageAspectRatio?: number;
  onImagePress?: (origin?: PreviewOrigin) => void;
  /** Optional ordinary-click override for unsupported workspace image files (e.g. toast + openWithSystem). */
  onFilePress?: () => void;
}) {
  const title = () => props.title?.trim() || resourceName(props.resource);
  const metaPath = () => resourceMetaPath(props.resource, props.filePath);
  const mime = () => props.mime ?? props.resource.mime;
  const version = () => outputVersion(props.threadId, props.resource);
  const subtitle = () => formatResourceSubtitle(metaPath(), mime(), props.resource.size);

  return (
    <If
      when={isSupportedImageMime(mime())}
      else={
        <View
          style={{ userSelect: "none" }}
          onMouseUp={(e) => {
            if (e.button === "left" && e.modifiers.shift)
              openAttachment(props.threadId, props.resource, true, false, props.live?.revision);
          }}
          onContextMenu={(e) =>
            openResourceContextMenu({ ref: props.resource, surface: "message_file", live: props.live }, e.pagePosition)
          }
          class={`group h-8 min-w-0 max-w-full self-start flex-row items-center gap-1.5 ${readingFont()}`}
        >
          <PressSurface
            accessibilityLabel={title()}
            tooltip={<TooltipText text={`${title()} · ${subtitle()}`} />}
            class="h-full min-w-0 shrink flex-row items-center gap-1.5 hover:bg-transparent"
            onPress={(e) => {
              if (!e.modifiers.shift || !e.clickCount) {
                if (!e.modifiers.shift && props.onFilePress) {
                  props.onFilePress();
                  return;
                }
                openAttachment(props.threadId, props.resource, e.modifiers.shift, false, props.live?.revision);
              }
            }}
          >
            <OutputLabel title={title()} path={metaPath()} mime={mime()} version={version()} />
          </PressSurface>
          <OutputActions resource={props.resource} live={props.live} />
        </View>
      }
    >
      <ImageThumb
        full
        height={INLINE_IMAGE_MAX_HEIGHT}
        aspectRatio={props.imageAspectRatio}
        attachment={props.resource}
        live={props.live}
        filePath={props.filePath}
        mime={mime()}
        version={version()}
        threadId={props.imageThreadId}
        ticketUrl={props.ticketUrl}
        ticketExpiresAt={props.ticketExpiresAt}
        label={title()}
        onPin={() => openAttachment(props.threadId, props.resource, true, true, props.live?.revision)}
        onPress={(origin) => props.onImagePress?.(origin)}
      />
    </If>
  );
}
