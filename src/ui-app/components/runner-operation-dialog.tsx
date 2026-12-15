import { useEffect, useRef, useState } from "react";
import { FolderOpen, LoaderCircle } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DeviceAuthorization } from "@/components/register-dialog";
import { store, type InstanceView, type SummaryPush } from "@/lib/host";
import { createRequestId } from "@/lib/request-id";
import { ManualGroupField, RunnerGroupPicker } from "./runner-group-picker";
import { isOrganizationUrl } from "../../github-target.ts";
import type { RegistrationGroup } from "../../types.ts";

export function RunnerOperationDialog({ inst, moving, summary, onClose }: { inst: InstanceView; moving?: boolean; summary: SummaryPush | null; onClose: () => void }) {
  const action = moving ? "move-group" : inst.unregistered ? "reregister" : "unregister";
  const [group, setGroup] = useState<RegistrationGroup>();
  const removing = action === "unregister";
  const [method, setMethod] = useState<"github" | "token">("github");
  const [token, setToken] = useState("");
  const [deleteLocalFiles, setDeleteLocalFiles] = useState(false);
  const [confirming, setConfirming] = useState(removing);
  const [requestId, setRequestId] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const submitting = useRef(false);
  const operation = summary?.runnerOperation?.requestId === requestId ? summary.runnerOperation : null;
  const busy = requestId !== null && (!operation || operation.status === "running");
  const finished = operation?.status === "ok";
  const authorization = busy && operation ? summary?.authorization : null;
  const waiting = authorization?.status === "waiting";
  const current = summary?.instances.find((item) => item.id === inst.id) ?? inst;
  const alreadyUnregistered = removing && operation?.status === "error" && current.unregistered;
  const blocked = Boolean(current.currentJob || (!moving && current.external) || current.processState === "starting" || current.processState === "stopping" || (summary?.task.status === "running" && !busy));
  const title = moving ? "切换 Runner 分组" : removing ? confirming ? "确认注销 runner？" : "授权注销 runner" : "重新注册 runner";
  const successTitle = moving ? "已切换分组" : removing ? deleteLocalFiles ? "已注销，实例文件已清理" : "已注销，文件已保留" : "已重新注册";
  useEffect(() => {
    if (operation && operation.status !== "running") submitting.current = false;
  }, [operation?.status]);
  const submit = () => {
    if (submitting.current || blocked || confirming) return;
    const nextId = createRequestId();
    submitting.current = true;
    setSubmitError(null);
    try {
      store.send({ type: "runner-operation", requestId: nextId, id: inst.id, action, method, group, token: token.trim(), deleteLocalFiles: removing && deleteLocalFiles });
      setRequestId(nextId);
    } catch {
      submitting.current = false;
      setSubmitError("请求未能发送到应用，请重试；若仍失败，请退出并重新启动应用。");
    } finally {
      setToken("");
    }
  };
  return <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
    <DialogContent showCloseButton={!busy} onEscapeKeyDown={(event) => { if (busy) event.preventDefault(); }} onInteractOutside={(event) => { if (busy) event.preventDefault(); }} className="flex max-h-[calc(100dvh-24px)] flex-col overflow-hidden sm:max-w-[520px]">
      <DialogHeader>
        <DialogTitle>{finished ? successTitle : title}</DialogTitle>
        <DialogDescription>{moving ? "切换后将沿用目标组的仓库和工作流权限，实例 ID 和工作文件保持不变。" : removing ? confirming ? "注销后，此 runner 将无法接收 GitHub 作业。请选择是否同时清理本地文件。" : "请授权从 GitHub 移除这个 runner。完成授权后才会停止实例并执行注销。" : "复用原安装目录和工作目录，重新授权并生成新的连接凭据，不清空工作文件。"}</DialogDescription>
      </DialogHeader>
      <div className="min-h-0 space-y-4 overflow-y-auto">
      <dl className="space-y-2 text-sm">
        <div><dt className="text-xs text-muted-foreground">实例</dt><dd className="break-all font-medium">{inst.name}</dd></div>
        <div><dt className="text-xs text-muted-foreground">GitHub 目标</dt><dd className="break-all">{inst.orgUrl}</dd></div>
        {moving ? <div><dt className="text-xs text-muted-foreground">分组（本地记录）</dt><dd className="break-all">{current.runnerGroup || "未记录"}</dd></div> : <>
          <div><dt className="text-xs text-muted-foreground">实例目录</dt><dd className="break-all select-text">{inst.dir}</dd></div>
          <div><dt className="text-xs text-muted-foreground">工作目录</dt><dd className="break-all select-text">{inst.workFolder || "未记录"}</dd></div>
        </>}
      </dl>
      {!busy && !finished && <>
        {!moving && <p className="text-sm text-muted-foreground">{removing ? confirming ? "不勾选也会完成注销，只保留本地文件，方便以后重新注册。取消则不会修改 runner。" : deleteLocalFiles ? "已选择：注销成功后清理本地 Runner 与 Work 目录。" : "已选择：注销后保留本地文件，可随时重新注册。" : "重新注册完成后保持停止状态，由你决定何时启动。若删除了安装文件，需要重新下载分发包。"}</p>}
        {confirming && <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3 text-sm has-[:disabled]:cursor-not-allowed">
          <input type="checkbox" className="mt-1 size-4 shrink-0 accent-primary" checked={deleteLocalFiles} disabled={blocked} onChange={(event) => setDeleteLocalFiles(event.target.checked)} aria-describedby="runner-cleanup-description" />
          <span><span className="font-medium">同时清理本地实例文件</span><span id="runner-cleanup-description" className={`mt-1 block text-xs ${deleteLocalFiles ? "text-bad" : "text-muted-foreground"}`}>{deleteLocalFiles ? "注销成功后永久删除实例目录和单独配置的 Work 目录，包括运行程序、缓存和日志，无法撤销。与用户目录或其他 Runner 重叠时会拒绝自动清理。" : "默认保留运行程序、工作文件和日志，方便以后重新注册。"}</span></span>
        </label>}
        {blocked && <p role="alert" className="text-sm text-bad">{current.currentJob ? "请等待当前作业完成后再操作。" : current.external ? "请先停止外部终端或系统服务中的 runner。" : "有任务正在执行或实例正在切换状态，请稍后重试。"}</p>}
        {!moving && !confirming && <fieldset className="space-y-3" disabled={blocked}>
          <legend className="mb-2 text-sm font-medium">授权方式</legend>
          <label className="flex items-center gap-2 text-sm"><input type="radio" name="runner-auth" checked={method === "github"} onChange={() => { setMethod("github"); setGroup(undefined); setToken(""); }} />手机 / 浏览器重新授权</label>
          <label className="flex items-center gap-2 text-sm"><input type="radio" name="runner-auth" checked={method === "token"} onChange={() => { setMethod("token"); setGroup(undefined); }} />已有{removing ? "注销" : "注册"} Token</label>
          {method === "token" && <><label htmlFor="runner-operation-token" className="block text-xs text-muted-foreground">{removing ? "填写 GitHub Remove runner 页面给出的移除 Token，不是注册 Token 或 PAT。" : "填写 GitHub New self-hosted runner 页面给出的注册 Token，不是 PAT。"}</label><Input id="runner-operation-token" type="password" autoComplete="off" value={token} onChange={(event) => setToken(event.target.value)} /></>}
          {!removing && method === "token" && isOrganizationUrl(inst.orgUrl) && <ManualGroupField group={group} onChange={setGroup} />}
        </fieldset>}
      </>}
      {authorization?.selection && <RunnerGroupPicker selection={authorization.selection} moving={moving} />}
      {busy && !authorization?.selection && (waiting && authorization?.userCode && authorization.verificationUri && authorization.expiresAt
        ? <DeviceAuthorization code={authorization.userCode} uri={authorization.verificationUri} expiresAt={authorization.expiresAt} />
        : <p role="status" className="flex items-center gap-2 text-sm"><LoaderCircle className="size-4 animate-spin" />{authorization?.message || operation?.message || "正在开始…"}</p>)}
      {busy && waiting && store.demo && <Button variant="secondary" onClick={() => void import("../demo").then(({ demoHost }) => demoHost.authorize())}>模拟手机已确认（演示）</Button>}
      {operation && operation.status !== "running" && <p role={operation.status === "error" ? "alert" : "status"} className={`text-sm ${operation.status === "error" ? "text-bad" : "text-muted-foreground"}`}>{operation.message}</p>}
      {submitError && <p role="alert" className="text-sm text-bad">{submitError}</p>}
      {!moving && finished && !(removing && deleteLocalFiles) && <p className="text-xs text-muted-foreground">可打开目录手动删除不需要的工作文件。保留安装文件和目录结构，才能直接重新注册。</p>}
      </div>
      <div className="flex flex-none flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
        {!moving && !(finished && removing && deleteLocalFiles) && <Button variant="ghost" disabled={!inst.workFolder} onClick={() => store.send({ type: "open-work-dir", id: inst.id })}><FolderOpen className="size-4" />打开工作目录</Button>}
        {busy ? <Button variant="outline" disabled={authorization?.status === "registering"} onClick={() => store.send({ type: "cancel-authorization" })}>取消授权</Button> : <>
          <Button variant="outline" onClick={onClose}>{finished || alreadyUnregistered ? "完成" : "取消"}</Button>
          {!finished && !alreadyUnregistered && (confirming
            ? <Button variant="destructive" disabled={blocked} onClick={() => setConfirming(false)}>下一步：授权注销</Button>
            : <>
              {removing && requestId === null && <Button variant="outline" onClick={() => setConfirming(true)}>上一步</Button>}
              <Button variant={removing ? "destructive" : "default"} disabled={blocked || (method === "token" && !token.trim())} onClick={submit}>{operation?.status === "error" ? "重试" : moving ? "授权并选择分组" : removing ? "授权并注销" : "授权并重新注册"}</Button>
            </>)}
        </>}
      </div>
    </DialogContent>
  </Dialog>;
}
