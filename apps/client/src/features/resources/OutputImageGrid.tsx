import { computed, View } from "nsh";
import type { ResourceRef } from "@suco/protocol/client";
import { INLINE_IMAGE_MAX_WIDTH } from "../session/imagePreviewLayout.ts";
import { openOutputGallery, showsAsImage, type PreviewOrigin } from "../session/Images.tsx";
import { imageAssetKey } from "../session/imageThumbnail.ts";
import { StandaloneOutput } from "./StandaloneOutput.tsx";

const OUTPUT_IMAGE_GRID_GAP = 6;
const GRID_COLS_2 = "minmax(0, 1fr) minmax(0, 1fr)";
const GRID_COLS_3 = "minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1fr)";

function gridColumnsFor(count: number): 2 | 3 {
  return count === 2 || count === 4 ? 2 : 3;
}

/**
 * Shared presentation for standalone assistant/delivery image groups:
 * - 1 image: preserves the existing proportional `StandaloneOutput` size.
 * - Multiple images use 4:3 tiles in two columns for 2 or 4 images, three columns otherwise.
 * Uses native CSS Grid tracks (`minmax(0, 1fr)`) with `maxWidth: "100%"` so tiles stay aligned and fit down to
 * narrow 312pt columns without per-image layout measurement.
 */
export function OutputImageGrid(props: {
  images: readonly { attachment: ResourceRef; label?: string }[];
  threadId: string;
  imageThreadId: string | undefined;
  gallery?: readonly ResourceRef[];
  onOpenImage?: (clicked: ResourceRef, origin?: PreviewOrigin) => void;
}) {
  const singleItem = computed(() => (props.images.length === 1 ? props.images[0]! : null));
  const columns = computed(() => gridColumnsFor(props.images.length));
  const entries = computed(() => {
    const seen = new Map<string, number>();
    return props.images.map((item) => {
      const assetKey = imageAssetKey(item.attachment);
      const occurrence = seen.get(assetKey) ?? 0;
      seen.set(assetKey, occurrence + 1);
      return {
        key: `${assetKey}#${occurrence}`,
        attachment: item.attachment,
        label: item.label,
      };
    });
  });

  const openAt = (clicked: ResourceRef, origin?: PreviewOrigin) => {
    const clickedKey = imageAssetKey(clicked);
    if (!showsAsImage(clicked) || !props.images.some((item) => imageAssetKey(item.attachment) === clickedKey)) {
      return;
    }
    if (props.onOpenImage) {
      props.onOpenImage(clicked, origin);
      return;
    }
    openOutputGallery(
      [...(props.gallery ?? []), ...props.images.map((item) => item.attachment)],
      { attachment: clicked, threadId: props.threadId },
      origin,
    );
  };

  return (
    <If when={props.images.length > 0}>
      <If
        when={singleItem()}
        else={
          <View
            class="self-start"
            style={{
              display: "grid",
              gridTemplateColumns: columns() === 2 ? GRID_COLS_2 : GRID_COLS_3,
              gap: OUTPUT_IMAGE_GRID_GAP,
              width: INLINE_IMAGE_MAX_WIDTH,
              maxWidth: "100%",
              minWidth: 0,
            }}
          >
            <Each of={entries()} key={(entry) => entry.key}>
              {(entry) => (
                <StandaloneOutput
                  threadId={props.threadId}
                  imageThreadId={props.imageThreadId}
                  resource={entry().attachment}
                  title={entry().label}
                  imageAspectRatio={4 / 3}
                  onImagePress={(origin) => openAt(entry().attachment, origin)}
                />
              )}
            </Each>
          </View>
        }
      >
        {(item) => (
          <StandaloneOutput
            threadId={props.threadId}
            imageThreadId={props.imageThreadId}
            resource={item().attachment}
            title={item().label}
            onImagePress={(origin) => openAt(item().attachment, origin)}
          />
        )}
      </If>
    </If>
  );
}
