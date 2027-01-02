import { computed, reduceMotion, signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { resourceName } from "@suco/protocol/client";
import { Chevron, ContinuousShimmer, Icon, RADIUS, ShimmerText } from "../../components/index.ts";
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import type { ConversationRowOf } from "../../stores/rowSpecs.ts";
import { openAttachment } from "../workbench/openFile.ts";
import { isToggled, setManyToggled } from "./expanded.ts";
import { ImageThumb, openPreview } from "./Images.tsx";

const GAP = 8;
const MIN_WIDTH = 126;

export function ActivityRow(props: { row: ConversationRowOf<"activity">; threadId: string }) {
  const width = signal(0);
  // Distribute the available width across full columns. A partial last row never stretches.
  const tileWidth = computed(() => {
    const columns = Math.max(1, Math.floor((width() + GAP) / (MIN_WIDTH + GAP)));
    return Math.floor((width() + GAP) / columns) - GAP;
  });
  const hasImages = () => props.row.images.length > 0;
  // Loading an older page may prepend images and change the group's first key.
  const foldKey = (key: string) => `imageActivity:${props.threadId}:${key}`;
  const open = computed(() => !props.row.imageView || !props.row.images.some(({ key }) => isToggled(foldKey(key))));
  return (
    <View class="gap-1">
      <If
        when={props.row.imageView}
        else={
          <View class="flex-row items-center gap-2 min-h-[28px]">
            <Icon name="laptop" size={16} class="text-muted-foreground" />
            <If
              when={props.row.live && !reduceMotion()}
              else={<Text class={`${uiText("sm", 400, 20)} text-muted-foreground`}>{props.row.title}</Text>}
            >
              <ShimmerText
                text={props.row.title}
                class={`${uiText("sm", 400, 20)} text-muted-foreground`}
                lightClass={`${uiText("sm", 400, 20)} text-foreground`}
              />
            </If>
            <If when={props.row.count !== ""}>
              <Text class={`${uiText(12.5)} tabular-nums text-faint`}>{props.row.count}</Text>
            </If>
          </View>
        }
      >
        <BaseButton
          accessibilityLabel={[props.row.title, props.row.count].filter(Boolean).join(" ")}
          disabled={!hasImages()}
          expanded={hasImages() ? open() : undefined}
          onPress={() =>
            setManyToggled(
              props.row.images.map(({ key }) => foldKey(key)),
              open(),
              props.threadId,
            )
          }
          class={`group min-h-7 max-w-full flex-row items-center gap-2 self-start ${RADIUS.md} focus-visible:outline-2 focus-visible:outline-ring ${
            hasImages() ? "cursor-pointer" : ""
          }`}
        >
          <Icon
            name="fileMedia"
            size={16}
            class={`shrink-0 text-faint ${hasImages() ? "group-hover:text-foreground" : ""}`}
          />
          <ContinuousShimmer
            active={props.row.live}
            baseClass={`${uiText("sm", 400, 20)} text-muted-foreground ${props.row.live ? "" : "group-hover:text-foreground"}`}
            lightClass={`${uiText("sm", 400, 20)} text-foreground`}
            render={(textClass) => <Text class={`line-clamp-1 ${textClass()}`}>{props.row.title}</Text>}
          />
          <If when={props.row.count !== ""}>
            <Text
              class={`shrink-0 ${uiText(12.5)} tabular-nums text-faint ${
                hasImages() ? "group-hover:text-muted-foreground" : ""
              }`}
            >
              {props.row.count}
            </Text>
          </If>
          <If when={hasImages()}>
            <Each of={[props.row.key]} key={(key) => key}>
              {() => <Chevron open={open()} size={12} tint="text-faint group-hover:text-foreground" class="shrink-0" />}
            </Each>
          </If>
        </BaseButton>
      </If>
      <If when={open() && (hasImages() || props.row.recent.length > 0)}>
        <View class="ml-6 gap-2">
          <If when={props.row.recent.length > 0}>
            <View>
              <Each of={props.row.recent} key={(step) => step.key}>
                {(step) => (
                  <View class="flex-row items-center gap-2 min-h-[26px]">
                    <Icon name={step().image ? "fileMedia" : "laptop"} size={14} class="text-faint" />
                    <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText(13)} text-muted-foreground`}>
                      {step().label}
                    </Text>
                  </View>
                )}
              </Each>
            </View>
          </If>
          <If when={hasImages()}>
            <View
              class="flex-row flex-wrap"
              style={{ gap: GAP }}
              onLayout={({ bounds }) => width.set(bounds.size.width)}
            >
              <If when={tileWidth() > 0}>
                <Each of={props.row.images} key={(image) => image.key}>
                  {(image, index) => (
                    <ImageThumb
                      attachment={image().ref}
                      width={tileWidth()}
                      height={Math.round(tileWidth() / 1.64)}
                      label={t("attachments.previewNamed", { name: resourceName(image().ref) })}
                      onPin={() => openAttachment(props.threadId, image().ref, true, true)}
                      onPress={(origin) =>
                        openPreview(
                          props.row.images.map(({ ref }) => ({
                            attachment: ref,
                            tool: true,
                            threadId: props.threadId,
                          })),
                          index(),
                          origin,
                        )
                      }
                    />
                  )}
                </Each>
              </If>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}
