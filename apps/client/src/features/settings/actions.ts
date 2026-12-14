// Settings: kept by the Host; a change is a command, and the snapshot's settings come back changed.
import { signal } from "nsh";
import { AlertDialog } from "nsh/base";
import type { SettingsPatch } from "@suco/protocol";
import { connection, describeFailure } from "../../services/host.ts";
import { orchestration } from "../../stores/host.ts";
import { showToast } from "../../stores/toast.ts";
import type { SettingsSectionId } from "../../stores/commandPalette.ts";
export type SettingsSection = SettingsSectionId;

/** The open settings dialog's section, `null` while closed. */
export const settingsSection = signal<SettingsSection | null>(null);

export function openSettings(section: SettingsSection = "general"): void {
  settingsSection.set(section);
}

export async function updateSettings(patch: SettingsPatch): Promise<boolean> {
  try {
    await connection.dispatch({ type: "settings.update", patch });
    return true;
  } catch (error) {
    showToast(`保存设置失败：${describeFailure(error)}`, { tone: "error" });
    return false;
  }
}

/** Exports every conversation as Markdown into a new folder under `directory`. */
export async function exportAll(directory: string): Promise<void> {
  try {
    const { folder, files } = await connection.request("export.markdown", { directory });
    showToast(`已导出 ${files} 个对话到 ${folder}`);
  } catch (error) {
    showToast(`导出失败：${describeFailure(error)}`, { tone: "error" });
  }
}

/** Two explicit confirmations of one immutable environment cut. */
export async function clearEnvironment(): Promise<void> {
  const state = orchestration();
  if (state.activeTurns.size > 0) {
    showToast(`有 ${state.activeTurns.size} 个会话正在运行，请先停止`, { tone: "error" });
    return;
  }
  try {
    const target = await connection.request("data.clearPreview", {});
    if (target.environmentId !== connection.environmentId) throw new Error("environment_mismatch");
    const first = await AlertDialog.show({
      title: "清除执行环境数据",
      description: `将从环境 ${target.environmentId} 移除 ${target.projects} 个项目，删除 ${target.threads} 个会话及其消息、委派记录和附件，恢复默认设置并断开所有设备。项目文件和模型服务商的历史记录会保留。`,
      actions: [
        { id: "next", label: "继续", role: "destructive" },
        { id: "cancel", label: "取消", role: "cancel" },
      ],
      closeOnEscape: true,
    });
    if (first.action !== "next") return;
    const second = await AlertDialog.show({
      title: "确定清除吗？",
      description: "清除后无法恢复。",
      actions: [
        { id: "clear", label: "清除", role: "destructive" },
        { id: "cancel", label: "取消", role: "cancel" },
      ],
      closeOnEscape: true,
    });
    if (second.action !== "clear") return;
    await connection.dispatch({
      type: "data.clear",
      environmentId: target.environmentId,
      expectedScope: target.expectedScope,
    });
    showToast("已清除执行环境数据");
  } catch (error) {
    showToast(`清除失败：${describeFailure(error)}`, { tone: "error" });
  }
}
