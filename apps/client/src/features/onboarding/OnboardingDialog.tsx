// First launch: whether each registered coding agent is installed and signed in, with what to run when
// not, and the project new conversations start in. Shown until finished or skipped (`settings.onboarded`).
import { uiFont, uiText } from "../../platform/fonts.ts";
import { ModalMark } from "../../platform/modals.ts";
import { Clipboard, signal, Text, View } from "nsh";
import { Dialog } from "nsh/base";
import type { ProviderSnapshot } from "@suco/protocol";
import { Button, Choice } from "../../components/index.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { orchestration, orchestrationSync, providers } from "../../stores/host.ts";
import { providerDisplayName } from "../../stores/providerMeta.ts";
import { showToast } from "../../stores/toast.ts";
import { openAddProject } from "../projects/actions.ts";
import { updateSettings } from "../settings/actions.ts";

const shown = () => orchestrationSync().loaded && !orchestration().settings.onboarded;
const finish = () => void updateSettings({ onboarded: true });

export function OnboardingDialog() {
  return (
    <If when={shown()}>
      <ModalMark onClose={finish} />
      <Dialog
        animation="fade"
        accessibilityLabel="开始使用 Suco"
        onOpenChange={({ open }) => {
          if (!open) finish();
        }}
        backdropClass="bg-black/30"
        class={`w-[520px] max-w-[94%] gap-5 my-auto self-center rounded-xl border border-border bg-background p-6 shadow-lg ${uiFont()}`}
      >
        <View class="gap-1">
          <Text class={`${uiText("lg", 600)} text-foreground`}>开始使用 Suco</Text>
          <Text class={`${uiText("sm")} text-muted-foreground`}>
            Suco 使用你本机已登录的编程 Agent，至少需要其中一个。
          </Text>
        </View>
        <View class="rounded-lg border border-border">
          <If when={providers()} else={<Text class={`px-4 py-3 ${uiText("sm")} text-muted-foreground`}>检测中…</Text>}>
            {(list) => (
              <If
                when={list().length > 0}
                else={<Text class={`px-4 py-3 ${uiText("sm")} text-muted-foreground`}>暂无可用 Provider</Text>}
              >
                <Each of={list()} key={(s) => s.provider}>
                  {(snapshot) => <ProviderRow snapshot={snapshot()} />}
                </Each>
              </If>
            )}
          </If>
        </View>
        <DefaultProject />
        <View class="flex-row justify-end gap-2">
          <Button label="稍后再说" variant="secondary" onPress={finish} />
          <Button label="开始使用" variant="primary" onPress={finish} />
        </View>
      </Dialog>
    </If>
  );
}

function Command(props: { text: string }) {
  return (
    <View class="flex-row items-center gap-2 rounded-md bg-muted py-1 pl-2.5 pr-1">
      <View class="flex-1" selectable>
        <Text class="font-mono text-xs text-foreground">{props.text}</Text>
      </View>
      <Button
        label="复制"
        variant="ghost"
        onPress={() => {
          Clipboard.writeText(props.text).then(
            () => showToast("已复制"),
            (error: unknown) => showToast(`复制失败：${describeFailure(error)}`, { tone: "error" }),
          );
        }}
      />
    </View>
  );
}

function ProviderRow(props: { snapshot: ProviderSnapshot }) {
  const checking = signal(false);
  const name = () => providerDisplayName(props.snapshot.provider, [props.snapshot]);
  const recheck = async () => {
    checking.set(true);
    try {
      await connection.request("providers.refresh", { provider: props.snapshot.provider });
    } catch (error) {
      showToast(`检测 ${name()} 失败：${describeFailure(error)}`, { tone: "error" });
    } finally {
      checking.set(false);
    }
  };
  const status = () => props.snapshot.status;
  const summary = () => {
    const s = status();
    switch (s.state) {
      case "checking":
        return { text: "检测中…", tone: "text-muted-foreground" };
      case "ready":
        return {
          text: [`已就绪，版本 ${s.version}`, s.account.label].filter(Boolean).join("，"),
          tone: "text-success",
        };
      case "not_installed":
        return { text: "未安装", tone: "text-warning" };
      case "not_logged_in":
        return { text: "未登录", tone: "text-warning" };
      case "version_too_old":
        return { text: `版本过旧（${s.version}，需 ${s.minimum} 及以上）`, tone: "text-warning" };
      case "error":
        return { text: "检测失败", tone: "text-destructive" };
    }
  };
  const help = () => {
    const s = status();
    const setup = props.snapshot.setup;
    if (!setup) return null;
    if (s.state === "not_installed" && setup.install)
      return { hint: "在终端里安装，装好后重新检测：", command: setup.install };
    if (s.state === "not_logged_in" && setup.login)
      return { hint: "在终端里运行命令并按提示登录，完成后重新检测：", command: setup.login };
    if (s.state === "version_too_old" && setup.upgrade)
      return { hint: "在终端里升级，升级后重新检测：", command: setup.upgrade };
    return null;
  };
  return (
    <View class="gap-2 border-b border-border px-4 py-3 last:border-b-0">
      <View class="flex-row items-center gap-3">
        <Text class={`${uiText("sm", 500)} text-foreground`}>{name()}</Text>
        <Text class={`line-clamp-1 flex-1 ${uiText("sm")} ${summary().tone}`}>{summary().text}</Text>
        <If when={status().state !== "ready"}>
          <Button label="重新检测" busy={checking() || status().state === "checking"} onPress={() => void recheck()} />
        </If>
      </View>
      <If when={help()}>
        {(h) => (
          <View class="gap-1.5">
            <Text class={`${uiText("xs")} text-muted-foreground`}>{h().hint}</Text>
            <Command text={h().command} />
          </View>
        )}
      </If>
      <If when={status().state === "error" ? (status() as { message: string }).message : null}>
        {(message) => <Text class={`line-clamp-3 ${uiText("xs")} text-destructive`}>{message()}</Text>}
      </If>
    </View>
  );
}

const projects = () => [...orchestration().projects.values()].toSorted((a, b) => a.name.localeCompare(b.name));
const chosen = () => {
  const id = orchestration().settings.defaultProjectId;
  return id !== null && orchestration().projects.has(id) ? id : "";
};

function DefaultProject() {
  return (
    <View class="gap-2">
      <Text class={`${uiText("sm", 500)} text-foreground`}>默认项目</Text>
      <Text class={`${uiText("xs")} text-muted-foreground`}>新对话默认在这个文件夹里运行，之后可以在设置里修改。</Text>
      <View class="flex-row items-center gap-2">
        <If when={projects().length > 0}>
          <Choice
            label="默认项目"
            items={[{ value: "", title: "无项目" }, ...projects().map((p) => ({ value: p.id, title: p.name }))]}
            value={chosen()}
            onChange={(value) => void updateSettings({ defaultProjectId: value ? value : null })}
          />
        </If>
        <Button
          label="添加项目…"
          onPress={() => openAddProject((projectId) => void updateSettings({ defaultProjectId: projectId }))}
        />
      </View>
    </View>
  );
}
