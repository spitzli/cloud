import { resolveMcpConsent } from "@/lib/server/mcp-consent";
import { makeConsentProof } from "@/lib/server/mcp-consent-policy";
import { delegationProjects } from "@/lib/server/mcp-delegation-bridge";
import { EyeIcon, LinkIcon } from "@heroicons/react/24/outline";
import { getTranslations } from "next-intl/server";
import { ProjectPicker } from "./project-picker";

export default async function McpConsentPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { requestId, sessionId, proof, after } = await searchParams;
  const t = await getTranslations("spitzli.mcpConsent");
  const context = await resolveMcpConsent(requestId, sessionId, proof, "view").catch(() => undefined);
  if (!context) {
    return <section className="spitzli-form"><h1>{t("expiredTitle")}</h1><p className="ztdl-p">{t("expiredBody")}</p></section>;
  }
  const action = `${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/mcp-consent/decision`;
  const projects = await delegationProjects(context.user.id, typeof after === "string" ? after : undefined).catch(() => undefined);
  const next = projects?.nextCursor && "?" + new URLSearchParams({
    requestId: context.requestId, sessionId: context.sessionId, proof: context.proof, after: projects.nextCursor,
  });
  return (
    <section className="spitzli-form spitzli-consent">
      <header className="spitzli-consent__header">
        <span className="spitzli-consent__mark" aria-hidden="true"><LinkIcon /></span>
        <h1>{t("title", { client: context.profile.clientName })}</h1>
        <p className="ztdl-p">{t("account", { login: context.user.loginName })}</p>
      </header>
      <div className="spitzli-consent__permissions">
        <EyeIcon aria-hidden="true" />
        <div><strong>{t("readTitle")}</strong><p>{t("readSummary")}</p></div>
      </div>
      {(["deny", "allow"] as const).map(decision => (
          <form key={decision} id={`mcp-${decision}`} method="post" action={action} data-consent-decision={decision}>
            <input type="hidden" name="requestId" value={context.requestId} />
            <input type="hidden" name="sessionId" value={context.sessionId} />
            <input type="hidden" name="decision" value={decision} />
            <input type="hidden" name="proof" value={makeConsentProof(
              context.profile, context.serviceConfig, context.authRequest, context.requestId, context.sessionProof, decision,
            )} />
          </form>
      ))}
      <ProjectPicker key={typeof after === "string" ? after : "first"} next={next}
        projects={projects?.items.map(project => ({
          id: project.id, icon: project.icon,
          name: project.name ?? t(project.personal ? "personalProject" : "unnamedProject"),
        })) ?? []}
        heading={t("projects")} hint={t("projectsHint")} nextLabel={t("nextProjects")}
        unavailable={t(projects ? "noProjects" : "projectsUnavailable")} allow={t("allow")} deny={t("deny")}
      />
      <p className="spitzli-consent__destination">{t("returnsTo", { host: new URL(context.authRequest.redirectUri).host })}</p>
    </section>
  );
}
