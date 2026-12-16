// Never copy arbitrary prompt fragments (paths, credentials, private names) into public Git refs.
const topics: [RegExp, string][] = [
  [/登录|登陆|\blogin\b|sign[ -]?in/i, "login"],
  [/侧边?栏|sidebar/i, "sidebar"],
  [/国际化|多语言|i18n/i, "i18n"],
  [/深色|暗色|dark mode/i, "dark-mode"],
  [/主题|theme/i, "theme"],
  [/快捷键|shortcut/i, "shortcuts"],
  [/输入框|composer/i, "composer"],
  [/归档|archive/i, "archive"],
  [/搜索|search/i, "search"],
  [/工作树|worktree/i, "worktree"],
  [/工作区|workspace/i, "workspace"],
  [/权限|permission/i, "permissions"],
  [/新手引导|onboarding/i, "onboarding"],
  [/设置|settings/i, "settings"],
  [/首页|home ?page/i, "homepage"],
  [/会话|session/i, "session"],
  [/缓存|cache/i, "cache"],
  [/分支|branch/i, "branch"],
  [/文档|readme|\bdocs\b/i, "docs"],
  [/打包|\bbuild\b/i, "build"],
  [/预览|preview/i, "preview"],
  [/通知|notification/i, "notifications"],
  [/导出|export/i, "export"],
  [/附件|attachment/i, "attachments"],
];
const aspects: [RegExp, string][] = [
  [/溢出|overflow/i, "overflow"],
  [/崩溃|crash/i, "crash"],
  [/截断|truncat/i, "truncation"],
  [/闪烁|flicker/i, "flicker"],
  [/泄漏|泄露|leak/i, "leak"],
  [/布局|窄窗|layout/i, "layout"],
  [/样式|style/i, "styles"],
  [/性能|performance/i, "performance"],
  [/动画|animation/i, "animation"],
  [/错误|error/i, "error"],
];
const verbs: [RegExp, string][] = [
  [/修复|修一下|解决|bug|fix|崩溃|溢出|报错/i, "fix"],
  [/重构|refactor/i, "refactor"],
  [/增加|新增|添加|实现|支持|加上|\badd\b|implement/i, "add"],
  [/移除|删除|remove/i, "remove"],
  [/检查|排查|review|check/i, "review"],
];

export function suggestedSlug(draft: string, seed: string) {
  const text = draft.trimStart().slice(0, 512);
  const match = (pairs: [RegExp, string][]) => pairs.find(([re]) => re.test(text))?.[1];
  const topic = match(topics),
    aspect = match(aspects);
  if (!topic && !aspect) return "wt-" + seed;
  return [match(verbs) ?? "improve", topic, aspect].filter(Boolean).join("-");
}

export function validSlug(slug: string) {
  return slug.length <= 48 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug);
}
