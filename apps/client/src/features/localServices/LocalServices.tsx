import { Image, openUrl, signal, Text, View } from "nsh";
import { AlertDialog, Button } from "nsh/base";
import { Chevron, Icon, TooltipText } from "../../components/index.ts";
import { codeFont, uiText } from "../../platform/fonts.ts";
import { t, tp } from "../../platform/i18n.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { showToast } from "../../stores/toast.ts";
import { localServices, refreshServices, type Service } from "./data.ts";
import socket from "./socket.svg";
import halt from "./halt.svg";

export function LocalServices(props: { threadId: string }) {
  const expanded = signal(true);
  const services = () => {
    const state = localServices(props.threadId);
    return state && "services" in state ? state.services : [];
  };
  const error = () => {
    const state = localServices(props.threadId);
    return state && "error" in state ? state.error : null;
  };
  return (
    <>
      <If when={error()}>
        {(reason) => (
          <Button class="flex-row items-center gap-2" onPress={() => refreshServices(props.threadId)}>
            <Text class={`flex-1 ${uiText("xs")} text-destructive`}>{t("localPorts.failed", { error: reason() })}</Text>
            <Text class={`${uiText("xs")} text-muted-foreground`}>{t("common.retry")}</Text>
          </Button>
        )}
      </If>
      <If when={services().length > 0}>
        <View>
          <Button
            class="-mx-1.5 min-h-7 flex-row items-center gap-2 rounded-md px-1.5 hover:bg-accent"
            onPress={() => expanded.set(!expanded())}
          >
            <Image src={socket} class="h-4 w-4 tint-current text-muted-foreground" />
            <Text class={`flex-1 ${uiText("sm")} text-foreground`}>{t("localPorts.title")}</Text>
            <Text class={`${uiText("xs")} text-muted-foreground`}>
              {tp("localPorts.count.one", "localPorts.count.other", services().length)}
            </Text>
            <Chevron open={expanded()} size={12} />
          </Button>
          <If when={expanded()}>
            <Each of={services()} key={(s) => s.id}>
              {(service) => (
                <ServiceRow
                  threadId={props.threadId}
                  service={service()}
                  last={service().id === services().at(-1)?.id}
                />
              )}
            </Each>
          </If>
        </View>
      </If>
    </>
  );
}

async function openPort(port: number) {
  try {
    if (!(await openUrl("http://localhost:" + port)).opened) showToast(t("message.openLinkNoApp"), { tone: "error" });
  } catch (error) {
    showToast(t("dock.openLinkFailed", { error: describeFailure(error) }), { tone: "error" });
  }
}

function ServiceRow(props: { threadId: string; service: Service; last: boolean }) {
  const busy = signal(false);
  const name = () => (props.service.name === "ssh" ? t("localPorts.ssh") : props.service.name);
  const web = () => !/^(?:postgres|mysqld|redis-server|mongod)$/i.test(props.service.name);
  const stop = async () => {
    const threadId = props.threadId;
    const { id, ports } = props.service;
    const { action } = await AlertDialog.show({
      title: t("localPorts.confirm", { name: name() }),
      description: t("localPorts.description", { ports: ports.join(", ") }),
      actions: [
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
        { id: "stop", label: t("localPorts.stop"), role: "destructive" },
      ],
      closeOnEscape: true,
    });
    if (action !== "stop") return;
    busy.set(true);
    try {
      await connection.request("localServices.stop", { threadId, serviceId: id });
    } catch (error) {
      showToast(t("localPorts.stopFailed", { error: describeFailure(error) }), { tone: "error" });
    } finally {
      busy.set(false);
      refreshServices(threadId);
    }
  };
  return (
    <View class="min-h-8 flex-row items-center">
      <View class="relative w-6 shrink-0 self-stretch">
        <View class="absolute left-[8px] top-0 h-4 w-3 rounded-bl-md border-b border-l border-border" />
        <If when={!props.last}>
          <View class="absolute bottom-0 left-[8px] top-4 w-px bg-border" />
        </If>
      </View>
      <View class="min-h-8 min-w-0 flex-1 flex-row items-center gap-1 rounded-md pl-1.5 hover:bg-muted">
        <View class="mr-1 h-1.5 w-1.5 shrink-0 rounded-full bg-success" />
        <Button
          class="group min-w-0 flex-1 flex-row items-center gap-1 self-stretch"
          disabled={!web()}
          onPress={() => void openPort(props.service.ports[0]!)}
        >
          <Text class={`line-clamp-1 min-w-0 shrink ${uiText("sm")} text-foreground`}>{name()}</Text>
          <If when={web()}>
            <Icon name="externalLink" size={12} class="text-faint opacity-0 group-hover:opacity-100" />
          </If>
        </Button>
        <View class="shrink flex-row flex-wrap items-center justify-end">
          <Each of={props.service.ports} key={(port) => port}>
            {(port) => (
              <>
                <If when={port() !== props.service.ports[0]}>
                  <View class="h-3 w-px bg-border" />
                </If>
                <Button
                  class="group h-6 items-center justify-center rounded px-1.5 enabled:hover:bg-accent"
                  disabled={!web()}
                  accessibilityLabel={web() ? t("localPorts.open", { port: port() }) : String(port())}
                  onPress={() => void openPort(port())}
                >
                  <Text class={`${codeFont()} text-[13px] text-muted-foreground group-hover:text-foreground`}>
                    {String(port())}
                  </Text>
                </Button>
              </>
            )}
          </Each>
        </View>
        <Button
          class="group h-6 w-6 shrink-0 items-center justify-center rounded-md hover:bg-destructive/10 disabled:opacity-40"
          accessibilityLabel={t("localPorts.stopName", { name: name() })}
          tooltip={<TooltipText text={t("localPorts.stopName", { name: name() })} />}
          disabled={busy()}
          onPress={() => void stop()}
        >
          <Image src={halt} class="h-4 w-4 tint-current text-faint group-hover:text-destructive" />
        </Button>
      </View>
    </View>
  );
}
