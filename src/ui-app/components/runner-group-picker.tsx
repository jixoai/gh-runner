import { useId, useState } from "react";
import { ExternalLink, Plus, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { store } from "@/lib/host";
import { groupAccess, groupSettingsUrl, validateGroupChoice } from "../../runner-groups.ts";
import type { GroupChoice, GroupSelection, RegistrationGroup, RunnerGroup } from "../../types.ts";

export function ManualGroupField({ group, onChange }: {
  group?: RegistrationGroup; onChange: (value?: RegistrationGroup) => void;
}) {
  const id = useId();
  return <div className="grid gap-1.5">
    <Label className="text-xs" htmlFor={id}>已有 Runner 分组名称（可选）</Label>
    <Input id={id} value={group?.mode === "named" ? group.name : ""} placeholder="留空使用默认分组" onChange={(event) => onChange(event.target.value.trim() ? { mode: "named", name: event.target.value } : undefined)} />
    <p className="text-xs text-muted-foreground">注册 Token 无法列出或新建分组。</p>
  </div>;
}

export function RunnerGroupPicker({ selection, moving = false }: { selection: GroupSelection; moving?: boolean }) {
  const { selectionId, groups, organization } = selection;
  const id = useId();
  const [value, setValue] = useState(groups.length ? moving ? "" : groups.find((group) => group.isDefault)?.id.toString() ?? "" : "new");
  const [name, setName] = useState("");
  const [scope, setScope] = useState<RunnerGroup["visibility"]>("private");
  const [allowPublic, setAllowPublic] = useState(false);
  const [repos, setRepos] = useState("");
  const [error, setError] = useState("");
  const creating = value === "new";
  const selected = groups.find((group) => String(group.id) === value);
  const submit = () => {
    const choice: GroupChoice = creating ? {
      name: name.trim(), visibility: scope, allowsPublic: allowPublic,
      repositories: scope === "selected" ? repos.split(/[,，\s]+/).filter(Boolean) : undefined,
    } : { id: Number(value) };
    try {
      validateGroupChoice(groups, choice);
      store.send({ type: "select-group", selectionId, choice });
    } catch (err) { setError(err instanceof Error ? err.message : "分组选择失败"); }
  };
  return <section className="space-y-3 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Label htmlFor={id} className="break-all">{organization} 的 Runner 分组</Label>
      <Button size="sm" variant="ghost" onClick={() => store.send({ type: "open-url", url: groupSettingsUrl(organization) })}>
        GitHub 分组设置<ExternalLink className="size-3.5" />
      </Button>
    </div>
    <Select value={value} onValueChange={(next) => { setValue(next); setError(""); }}>
      <SelectTrigger id={id} className="w-full min-w-0 [&>span]:truncate"><SelectValue placeholder="选择目标分组" /></SelectTrigger>
      <SelectContent position="popper" className="max-h-64 w-[var(--radix-select-trigger-width)]">
        {groups.map((group) => <SelectItem key={group.id} value={String(group.id)}><span className="break-all">{group.name}{group.isDefault ? "（默认）" : ""}</span></SelectItem>)}
        <SelectItem value="new"><Plus />新建分组</SelectItem>
      </SelectContent>
    </Select>
    {selected && <p className="text-xs text-muted-foreground">仓库访问范围：{groupAccess(selected)}</p>}
    {creating && <>
      <div className="grid gap-1.5"><Label htmlFor={`${id}-name`}>新分组名称</Label>
        <Input id={`${id}-name`} value={name} onChange={(event) => setName(event.target.value)} placeholder="例如 macOS Build" />
      </div>
      <div className="grid gap-1.5"><Label htmlFor={`${id}-scope`}>仓库访问范围</Label>
        <Select value={scope} onValueChange={(next: RunnerGroup["visibility"]) => { setScope(next); setAllowPublic(false); }}>
          <SelectTrigger id={`${id}-scope`} className="w-full"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="private">仅私有仓库</SelectItem>
            <SelectItem value="selected">指定仓库</SelectItem>
            <SelectItem value="all">所有仓库</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {scope === "selected" && <div className="grid gap-1.5"><Label htmlFor={`${id}-repos`}>仓库名（不含组织前缀）</Label>
        <Input id={`${id}-repos`} value={repos} onChange={(event) => setRepos(event.target.value)} placeholder="app, website" />
      </div>}
      {scope !== "private" && <Label className="flex justify-between">允许公开仓库使用该组<Switch checked={allowPublic} onCheckedChange={setAllowPublic} /></Label>}
    </>}
    {(creating ? allowPublic : selected?.allowsPublic) && <p className="flex gap-2 text-xs leading-relaxed text-warn"><TriangleAlert className="size-4 shrink-0" />公开仓库的外部 PR 可能在组内机器上执行不可信代码。建议使用隔离的专用 Runner 并限定仓库。</p>}
    {error && <p role="alert" className="text-xs text-bad">{error}</p>}
    <div className="flex justify-end"><Button disabled={!value || (creating && !name.trim())} onClick={submit}>
      {creating ? "新建分组并" : "确认"}{moving ? "切换" : "注册"}
    </Button></div>
  </section>;
}
