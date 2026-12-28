import { computed, Image, signal, Text, View } from "nsh";
import type { ResourceRef } from "@suco/protocol/client";
import { HOVER_REVEAL, Icon } from "../../components/index.ts";
import { uiText } from "../../platform/fonts.ts";
import { FILE_CATEGORY_TONE, type FileTone } from "../../stores/filePresentation.ts";
import { outputLabel } from "../../stores/outputLabel.ts";
import { ResourceActionMenu } from "./ResourceActionMenu.tsx";
import type { ResourceTarget } from "./executor.ts";
import code from "../../../assets/icons/output/code.svg";
import pdf from "../../../assets/icons/output/pdf.svg";
import data from "../../../assets/icons/output/data.svg";
import media from "../../../assets/icons/output/media.svg";
import text from "../../../assets/icons/output/text.svg";
import slide from "../../../assets/icons/output/slide.svg";
import video from "../../../assets/icons/output/video.svg";
import audio from "../../../assets/icons/output/audio.svg";
import config from "../../../assets/icons/output/config.svg";
import archive from "../../../assets/icons/output/archive.svg";
import shell from "../../../assets/icons/output/shell.svg";
import file from "../../../assets/icons/output/file.svg";

// The slide tint is decorative. Its contrast on the highlighted paper is too low for title text.
const slideTone: FileTone = {
  text: "text-file-slide",
  hoverText: "",
  bg: "bg-file-slide",
  border: "border-file-slide",
};
const genericTone: FileTone = {
  text: "text-file-generic",
  hoverText: "group-hover:text-file-generic",
  bg: "bg-file-generic",
  border: "border-file-generic",
};

const papers = { code, pdf, data, media, text, slide, video, audio, config, archive, shell, file, folder: null };

const tones = {
  ...FILE_CATEGORY_TONE,
  slide: slideTone,
  file: genericTone,
  audio: FILE_CATEGORY_TONE.media,
  video: FILE_CATEGORY_TONE.media,
};

export function OutputLabel(props: {
  title: string;
  path: string;
  mime?: string;
  version?: number;
  compact?: boolean;
}) {
  const label = computed(() => outputLabel(props.title, props.path, props.mime));
  const paper = () => papers[label().glyph];
  const tone = () => tones[label().glyph];
  const size = () => (props.compact ? 16 : 20);
  const type = () => uiText(props.compact ? 13 : 13.5, props.compact ? 400 : 500, 20);
  return (
    <>
      <View class="shrink-0 justify-center" style={{ width: size(), height: size() }}>
        <If when={props.version !== undefined}>
          {/* Clip at the front sheet's left edge (3.5 on a 20pt canvas, shifted right by 1pt). */}
          <View
            class="absolute -left-1 bottom-0 top-0 justify-center overflow-hidden"
            style={{ width: 5 + (size() * 3.5) / 20 }}
          >
            <View
              class={`ml-[5px] shrink-0 -rotate-[8deg] rounded-[2px] border ${tone().border} opacity-55 transition-transform duration-150 ease-out-strong group-hover:-rotate-[16deg] motion-reduce:transition-none`}
              style={{ width: size() / 2, height: size() * 0.75 }}
            />
          </View>
        </If>
        <If when={paper()} else={<Icon name="folder" size={16} class={tone().text} />}>
          {(src) => (
            <Image
              src={src()}
              class={`tint-current ${tone().text}`}
              style={{ width: size(), height: size(), marginLeft: props.version ? 1 : 0 }}
            />
          )}
        </If>
      </View>
      <View class="min-w-0 shrink flex-row items-center">
        <If when={!props.compact}>
          <View
            class={`pointer-events-none absolute -left-1 -right-1 bottom-0 top-0 scale-y-[0.15] rounded-sm group-hover:scale-y-100 ${tone().bg} opacity-[0.10] dark:opacity-[0.16] transition-transform duration-150 ease-out-strong motion-reduce:transition-none`}
            style={{ transformOrigin: "50% 100%" }}
          />
        </If>
        <Text class={`line-clamp-1 min-w-0 shrink text-foreground ${type()} ${props.compact ? "" : tone().hoverText}`}>
          {label().name}
        </Text>
        <If when={label().suffix}>
          {(suffix) => <Text class={`shrink-0 text-muted-foreground ${uiText(13, 400, 20)}`}>{suffix()}</Text>}
        </If>
      </View>
      <If when={label().format}>
        {(format) => <Text class={`shrink-0 text-faint ${uiText(10, 500)}`}>{format()}</Text>}
      </If>
      <If when={props.version}>
        {(version) => <Text class={`h-5 shrink-0 tabular-nums text-faint ${uiText(10)}`}>v{version()}</Text>}
      </If>
    </>
  );
}

export function OutputActions(props: { resource: ResourceRef; live?: ResourceTarget["live"]; time?: string }) {
  const open = signal(false);
  return (
    <View class="min-w-5 shrink-0 items-end justify-center">
      <If when={props.time}>
        {(time) => (
          <Text
            class={`${uiText("xs")} text-faint ${open() ? "opacity-0" : "group-hover:opacity-0 group-focus-within:opacity-0"}`}
          >
            {time()}
          </Text>
        )}
      </If>
      <View
        class={`${props.time ? "absolute right-0" : ""} ${open() ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"} ${HOVER_REVEAL}`}
      >
        <ResourceActionMenu
          resource={props.resource}
          live={props.live}
          surface="message_file"
          open={open()}
          onOpenChange={(value) => open.set(value)}
        />
      </View>
    </View>
  );
}
