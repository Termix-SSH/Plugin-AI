import { useEffect, useState } from "react";
import { useTranslation } from "@termix-ssh/plugin-sdk/frontend";
import {
  Button,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@termix-ssh/plugin-sdk/ui";
import { toast } from "sonner";
import { aiApp } from "./app-ref";
import {
  planAction,
  planCatalog,
  selectPlanModel,
  type PlanStatus,
  type AiProvider,
} from "./ai-api";
import { ManageUsage } from "./ManageUsage";
import { getErrorMessage } from "./errors";

export function PlanSettings({
  provider,
  onDelete,
  onChanged,
}: {
  provider: AiProvider;
  onDelete: () => void;
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  const { id, label, defaultModel } = provider;
  const [status, setStatus] = useState<PlanStatus>();
  const [ticket, setTicket] = useState("");
  const [proof, setProof] = useState("");
  const [models, setModels] = useState<Awaited<ReturnType<typeof planCatalog>>>(
    [],
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (e) {
      setError(getErrorMessage(e, t("plan.failed")));
      // A catalog request or model change can pause usage or expire a grant.
      await planAction(id, "status")
        .then(setStatus)
        .catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }
  async function refresh() {
    const next = await planAction(id, "status");
    setStatus(next);
    setModels([]);
    if (next.enabled && !next.paused) {
      const list = await planCatalog(id);
      setModels(list);
      if (!list.length) setError(t("plan.empty"));
    }
  }
  useEffect(() => {
    void run(refresh);
  }, [id]);
  function clear() {
    setTicket("");
    setProof("");
  }
  async function finish() {
    const result = await planAction(id, "finish", {
      ticket,
      proof: proof.trim(),
    });
    clear();
    if (result.ticket) {
      setTicket(result.ticket);
      setError(t("plan.retry"));
      return;
    }
    if (result.welcome)
      await aiApp().confirm({
        title: t("plan.welcome"),
        description: t("plan.info"),
        confirmLabel: t("plan.gotIt"),
      });
    await refresh();
  }
  async function logout() {
    clear();
    const result = await planAction(id, "logout");
    setStatus({ connected: false, enabled: false, paused: false });
    setModels([]);
    if (!result.revoked) toast.error(t("plan.revocation"));
    await refresh();
  }
  return (
    <div className="flex flex-col gap-2 border-b border-border py-3 text-xs">
      <strong>{label} · ChatGPT</strong>
      <p>
        {t("plan.info")} <ManageUsage />
      </p>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {status && !status.connected && <p>{t("plan.disconnected")}</p>}
      {status?.connected && !status.enabled && <p>{t("plan.disabled")}</p>}
      {status?.paused && (
        <p>
          {t("plan.limit")} <ManageUsage />
        </p>
      )}
      {status?.enabled && !status.paused && (
        <div>
          <Label htmlFor={"plan-model-" + id}>{t("ai.defaultModel")}</Label>
          <Select
            disabled={busy || !models.length}
            value={
              models.some((m) => m.slug === defaultModel) ? defaultModel! : ""
            }
            onValueChange={(value) =>
              void run(async () => {
                await selectPlanModel(id, value);
                onChanged();
                toast.success(t("ai.providerUpdated"));
              })
            }
          >
            <SelectTrigger id={"plan-model-" + id} size="sm" className="w-full">
              <SelectValue placeholder={t("ai.modelPlaceholder")} />
            </SelectTrigger>
            <SelectContent>
              {models.map((m) => (
                <SelectItem key={m.slug} value={m.slug}>
                  {m.display_name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
      {ticket && (
        <div className="flex flex-col gap-2">
          <p>{t("plan.helper")}</p>
          <Input
            readOnly
            aria-label={t("plan.ticket")}
            value={ticket}
            onFocus={(e) => e.target.select()}
          />
          <Label htmlFor={"plan-proof-" + id}>{t("plan.proof")}</Label>
          <Input
            id={"plan-proof-" + id}
            autoComplete="off"
            value={proof}
            onChange={(e) => setProof(e.target.value)}
          />
          <Button
            size="sm"
            disabled={busy || !proof.trim()}
            onClick={() => void run(finish)}
          >
            {t("plan.finish")}
          </Button>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              const app = aiApp();
              if (!app.downloadFromApi) throw new Error(t("plan.source"));
              await app.downloadFromApi("/chatgpt/helper", {
                fileName: "chatgpt-login.mjs",
              });
            })
          }
        >
          {t("plan.download")}
        </Button>
        <Button
          size="sm"
          className="bg-black text-white"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              clear();
              setTicket((await planAction(id, "start")).ticket!);
            })
          }
        >
          {t("plan.continue")}
        </Button>
        {status?.paused && (
          <Button
            size="sm"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await planAction(id, "resume");
                await refresh();
              })
            }
          >
            {t("plan.resume")}
          </Button>
        )}
        {status?.connected && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void run(logout)}
          >
            {t("plan.logout")}
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => void run(refresh)}
        >
          {t("ai.modelRefresh")}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onDelete}>
          {t("ai.removeProvider")}
        </Button>
      </div>
    </div>
  );
}
