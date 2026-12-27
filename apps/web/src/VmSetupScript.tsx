import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FieldError } from "@/components/ui/field";
import { useAction } from "@/hooks/use-action";
import { api } from "./api.ts";
import { ScriptEditor } from "./ScriptEditor.tsx";

/** Edits the setup script every new VM gets. An empty one is removed. */
export function VmSetupScriptDialog({ onClose }: { onClose: () => void }) {
  const [saved, setSaved] = useState<string>();
  const [draft, setDraft] = useState<string>();
  const reading = useAction();
  const saving = useAction();
  useEffect(() => {
    void reading.run(async () => setSaved((await api<{ script: string | null }>("/setup-script")).script ?? ""));
  }, []);
  const save = () =>
    void saving
      .run(() => api("/setup-script", { method: "PUT", body: { script: draft } }))
      .then((ok) => {
        if (!ok) return;
        toast.success("Setup script saved for new VMs.");
        onClose();
      });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-2xl">
        <DialogHeader className="min-w-0 pr-8">
          <DialogTitle>Setup script for new VMs</DialogTitle>
          <DialogDescription>Installs tools on every new VM, before a repository's own setup script. Do not put passwords or keys in it.</DialogDescription>
        </DialogHeader>
        <div className="-mx-1 flex min-h-0 flex-col gap-2 overflow-y-auto p-1">
          <ScriptEditor
            aria-label="Setup script for new VMs"
            placeholder={saved === undefined && !reading.error ? "Loading" : "sudo apt-get update\nsudo apt-get install -y ffmpeg"}
            value={draft ?? saved ?? ""}
            readOnly={saving.busy || saved === undefined}
            onChange={(event) => setDraft(event.target.value)}
          />
          <p className="text-[13px] text-muted-foreground">Saving builds the snapshots new VMs start from again, which can cost money. VMs you already have stay as they are.</p>
          {reading.error && <FieldError>{reading.error}</FieldError>}
          {saving.error && <FieldError>{saving.error}</FieldError>}
        </div>
        <DialogFooter>
          <Button type="button" disabled={saving.busy || draft === undefined || draft === saved} onClick={save}>
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
