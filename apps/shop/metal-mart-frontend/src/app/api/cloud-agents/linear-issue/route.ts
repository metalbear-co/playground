/**
 * "New demo ticket" for the Cloud Agents dashboard.
 *
 * POST copies a template Linear issue into a new issue in the same team: same
 * title, description, labels, priority, estimate and project, with status
 * Backlog and the "claude-agent-demo" label (added when the template lacks it,
 * because the agent refuses issues without it). The dashboard then adds the new
 * ticket as a task row. GET reports whether the feature is configured and which
 * templates it can copy, so the page shows one button for each template, and only
 * when it works.
 *
 *   GET                         -> {configured, template, templates: [{id, label}]}
 *   POST [{"template": "SOL-262"}] -> {ok, ticket, title, url, template}
 *        Authorization: Bearer <CLOUD_AGENTS_CALLBACK_TOKEN>
 *
 * POST copies the template named in the body, or the first template when the body
 * names none. It copies only a configured template: the copy gets the demo label,
 * so copying any issue on request would let a token holder put that label on a
 * real customer request.
 *
 * The Linear API key never leaves the server. POST requires the dashboard
 * token: the page is public, and the endpoint must not let anyone create issues.
 *
 * Configuration (server-side env):
 *   LINEAR_API_KEY               - Linear personal API key with Read and Create
 *                                  issues permissions on the templates' team
 *                                  (cloud-agents secret).
 *   CLOUD_AGENTS_TEMPLATE_ISSUE  - identifier of the main issue to copy, e.g.
 *                                  SOL-205, shown as "New demo ticket"
 *                                  (cloud-agents secret).
 *   CLOUD_AGENTS_EXTRA_TEMPLATES - more issues to copy, each with its button text:
 *                                  "SOL-262=New yellow banner ticket", several
 *                                  separated by ";" (deployment env).
 *   LINEAR_API_URL               - API endpoint override (tests).
 */

import { denyUnlessAuthorized } from "@/lib/cloud-agents-auth";
import { normalizeTicket } from "@/lib/cloud-agents-store";

const LINEAR_API_URL = process.env.LINEAR_API_URL ?? "https://api.linear.app/graphql";
const DEMO_LABEL = "claude-agent-demo";

type Template = {
  identifier: string;
  title: string;
  description: string | null;
  priority: number | null;
  estimate: number | null;
  project: { id: string } | null;
  team: { id: string; states: { nodes: { id: string; name: string; position: number }[] } };
  labels: { nodes: { id: string; name: string }[] };
};

type TemplateChoice = { id: string; label: string };

function templates(): TemplateChoice[] {
  const list: TemplateChoice[] = [];
  const main = normalizeTicket(process.env.CLOUD_AGENTS_TEMPLATE_ISSUE);
  if (main) list.push({ id: main, label: "New demo ticket" });
  for (const part of (process.env.CLOUD_AGENTS_EXTRA_TEMPLATES ?? "").split(";")) {
    const eq = part.indexOf("=");
    const id = normalizeTicket(eq < 0 ? part : part.slice(0, eq));
    if (!id || list.some((t) => t.id === id)) continue;
    const label = (eq < 0 ? "" : part.slice(eq + 1)).trim().slice(0, 40) || `New ${id} ticket`;
    list.push({ id, label });
  }
  return list;
}

function config(): { key: string; templates: TemplateChoice[] } | null {
  const key = process.env.LINEAR_API_KEY?.trim();
  const list = templates();
  return key && list.length ? { key, templates: list } : null;
}

async function linear<T>(key: string, query: string, variables: Record<string, unknown>): Promise<T> {
  const res = await fetch(LINEAR_API_URL, {
    method: "POST",
    headers: { Authorization: key, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
    cache: "no-store",
  });
  const body = (await res.json().catch(() => null)) as { data?: T; errors?: { message?: string }[] } | null;
  if (!res.ok || !body || body.errors?.length || !body.data) {
    const msg = body?.errors?.map((e) => e.message).join("; ") || `HTTP ${res.status}`;
    throw new Error(`Linear API: ${msg}`);
  }
  return body.data;
}

const TEMPLATE_QUERY = `query Template($id: String!) {
  issue(id: $id) {
    identifier title description priority estimate
    project { id }
    team { id states(filter: { type: { eq: "backlog" } }) { nodes { id name position } } }
    labels { nodes { id name } }
  }
}`;

const LABEL_QUERY = `query DemoLabel($name: String!) {
  issueLabels(filter: { name: { eq: $name } }) { nodes { id name } }
}`;

const CREATE_MUTATION = `mutation Copy($input: IssueCreateInput!) {
  issueCreate(input: $input) { success issue { identifier title url } }
}`;

export async function GET() {
  const c = config();
  return Response.json({
    configured: Boolean(c),
    template: c?.templates[0].id ?? null,
    templates: c?.templates ?? [],
  });
}

export async function POST(req: Request) {
  const denied = denyUnlessAuthorized(req);
  if (denied) return denied;
  const c = config();
  if (!c) {
    return Response.json(
      { ok: false, error: "New demo ticket is not configured: LINEAR_API_KEY and CLOUD_AGENTS_TEMPLATE_ISSUE are needed" },
      { status: 503 }
    );
  }

  const body = (await req.json().catch(() => null)) as { template?: unknown } | null;
  let template = c.templates[0].id;
  if (body?.template !== undefined && body.template !== null && body.template !== "") {
    const asked = normalizeTicket(body.template);
    if (!asked || !c.templates.some((t) => t.id === asked)) {
      return Response.json({ ok: false, error: `${String(body.template)} is not a demo template` }, { status: 400 });
    }
    template = asked;
  }

  try {
    const { issue: t } = await linear<{ issue: Template | null }>(c.key, TEMPLATE_QUERY, { id: template });
    if (!t) throw new Error(`template issue ${template} not found`);

    // The team's Backlog status: the backlog-type state named "Backlog", else the first one.
    const states = [...t.team.states.nodes].sort((a, b) => a.position - b.position);
    const backlog = states.find((s) => s.name.toLowerCase() === "backlog") ?? states[0];
    if (!backlog) throw new Error("the template's team has no Backlog status");

    const labelIds = t.labels.nodes.map((l) => l.id);
    if (!t.labels.nodes.some((l) => l.name === DEMO_LABEL)) {
      const { issueLabels } = await linear<{ issueLabels: { nodes: { id: string }[] } }>(c.key, LABEL_QUERY, {
        name: DEMO_LABEL,
      });
      if (!issueLabels.nodes[0]) throw new Error(`label ${DEMO_LABEL} not found in Linear`);
      labelIds.push(issueLabels.nodes[0].id);
    }

    const input: Record<string, unknown> = {
      teamId: t.team.id,
      title: t.title,
      labelIds,
      stateId: backlog.id,
    };
    if (t.description) input.description = t.description;
    if (t.priority) input.priority = t.priority;
    if (t.estimate !== null && t.estimate !== undefined) input.estimate = t.estimate;
    if (t.project) input.projectId = t.project.id;

    const { issueCreate } = await linear<{
      issueCreate: { success: boolean; issue: { identifier: string; title: string; url: string } | null };
    }>(c.key, CREATE_MUTATION, { input });
    if (!issueCreate.success || !issueCreate.issue) throw new Error("Linear did not create the issue");

    return Response.json({
      ok: true,
      ticket: issueCreate.issue.identifier,
      title: issueCreate.issue.title,
      url: issueCreate.issue.url,
      template: t.identifier,
    });
  } catch (err) {
    return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}
