import { useTranslation } from "@termix-ssh/plugin-sdk/frontend";
export function ManageUsage() {
  const { t } = useTranslation();
  return (
    <a
      className="font-medium underline"
      href="https://chatgpt.com/settings/usage"
      target="_blank"
      rel="noopener noreferrer"
    >
      {t("plan.manage")}
    </a>
  );
}
