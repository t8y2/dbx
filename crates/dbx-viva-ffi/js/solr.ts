// What the web client reads from the answers of Solr for SolrAdmin.vue, for solr.rs. See
// build-mongo.mjs.
import { parseJsonPreservingLargeNumbers } from "@/lib/common/safeJsonFormat";
import {
  buildSolrQuery,
  parseAnalysisResponse,
  parseCoreStatus,
  parseIndexStats,
  parseParamsetNames,
  parseReplicationDetails,
  parseServerCwd,
  parseSolrNumFound,
  parseSolrSchema,
  parseSolrSystemInfo,
  solrAdminPath,
  solrAdminViewById,
  solrAnalysisPath,
  solrReleaseAgeDays,
  type SolrAdminViewId,
  type SolrQueryFormState,
} from "@/lib/solr/solrAdmin";

type Fields = Record<string, unknown>;

// The engine has none. It writes a space as a plus sign, as forms do.
class SearchParams {
  private list: [string, string][] = [];
  append(name: string, value: string) {
    this.list.push([name, String(value)]);
  }
  set(name: string, value: string) {
    const at = this.list.findIndex(([other]) => other === name);
    if (at < 0) return this.append(name, value);
    this.list = this.list.filter(([other], index) => other !== name || index === at);
    this.list[at] = [name, String(value)];
  }
  toString() {
    const escaped = (text: string) => encodeURIComponent(text).replace(/%20/g, "+").replace(/[!'()~]/g, (sign) => `%${sign.charCodeAt(0).toString(16).toUpperCase()}`);
    return this.list.map((pair) => pair.map(escaped).join("=")).join("&");
  }
}
if (typeof URLSearchParams === "undefined") Object.assign(globalThis, { URLSearchParams: SearchParams });

interface View {
  view: SolrAdminViewId | "cores" | "analyse";
  core: string;
  field?: string;
  text?: string;
  query?: string;
}

// byName is localeCompare as a browser has it, which takes no account of case first; the
// engine here compares codes.
function byName(a: string, b: string): number {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x < y ? -1 : x > y ? 1 : a < b ? 1 : a > b ? -1 : 0;
}

const CORES = "/admin/cores?action=STATUS";

/** What a view asks for. The first answer is the one that is shown as it is. */
export function solrPaths({ view, core, field, text, query }: View): string[] {
  const at = `/${encodeURIComponent(core)}`;
  if (view === "cores") return [CORES];
  if (view === "analyse") return [solrAnalysisPath(core, field ?? "", text ?? "", query || undefined)];
  if (view === "query") return [`${at}/config/params`];
  const known = solrAdminViewById(view);
  if (!known?.path) return [];
  const first = solrAdminPath(known, core);
  return view === "overview" ? [first, `${at}/replication?command=details`, `${at}/admin/ping`, "/admin/info/properties", CORES] : [first];
}

const object = (value: unknown): Fields => (value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {});
const text = (value: unknown) => (value === undefined || value === null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value));

function parsed(answer: string | null): unknown {
  if (!answer) return null;
  try {
    return parseJsonPreservingLargeNumbers(answer);
  } catch {
    return answer;
  }
}

/** An analysis whose chains are lists of pairs, which the servers write as name, tokens, name, tokens. */
function inPairs(body: unknown) {
  const fields = Object.entries(object(object(object(body).analysis).field_names)).map(([name, value]) => {
    const chains = Object.entries(object(value)).map(([chain, stages]) => {
      if (!Array.isArray(stages) || Array.isArray(stages[0])) return [chain, stages];
      const pairs = stages.flatMap((stage, i) => (i % 2 ? [[stages[i - 1], Array.isArray(stage) ? stage : [stage]]] : []));
      return [chain, pairs]; // what filters characters has a text and no tokens
    });
    return [name, Object.fromEntries(chains)];
  });
  return { analysis: { field_names: Object.fromEntries(fields) } };
}

/** What a view shows of the answers, each null when its request failed. */
export function solrShown({ view, field, answers }: View & { answers: (string | null)[] }) {
  const bodies = answers.map(parsed);
  const body = bodies[0];
  switch (view) {
    case "dashboard": {
      const system = parseSolrSystemInfo(body);
      // Solr 9 gives the share as a fraction and only the text as a percentage.
      const share = /%([\d.]+)/.exec(system.jvmMemUsed ?? "");
      if (share) system.jvmMemUsedPct = Number(share[1]);
      return { system, outdated: (solrReleaseAgeDays(system.solrImpl) ?? 0) > 365 };
    }
    case "javaProps":
      return { properties: Object.entries(object(object(body)["system.properties"])).map(([name, value]) => [name, text(value)]).sort(([a], [b]) => byName(a!, b!)) };
    case "logging": {
      const loggers = object(body).loggers;
      return { loggers: (Array.isArray(loggers) ? loggers : []).map(object).map(({ name, level, set }) => ({ name: text(name), level: text(level), set: set === true })).sort((a, b) => byName(a.name, b.name)) };
    }
    case "cores":
    case "coreAdmin":
      return { cores: parseCoreStatus(body) };
    case "overview":
      return { stats: parseIndexStats(body), replication: parseReplicationDetails(bodies[1]), ping: text(object(bodies[2]).status), cwd: parseServerCwd(bodies[3]) ?? "", cores: parseCoreStatus(bodies[4]) };
    case "replication": {
      const details = parseReplicationDetails(body);
      return { replication: details, follower: Object.entries(details?.follower ?? {}).map(([name, value]) => [name, text(value)]) };
    }
    case "ping":
      return { ping: text(object(body).status), milliseconds: object(object(body).responseHeader).QTime ?? null };
    case "schema":
      return { schema: parseSolrSchema(body) };
    case "analyse":
      return { analysis: parseAnalysisResponse(inPairs(body), field ?? "") };
    case "query":
      return { paramsets: parseParamsetNames(body) };
    case "segments":
      return {
        segments: Object.entries(object(object(body).segments))
          .map(([name, value]) => [name, object(value)] as const)
          .map(([name, info]) => ({ name, docs: text(info.numDocs), deleted: text(info.delDocs ?? info.deletedDocs), size: Number(info.sizeInBytes ?? info.size ?? NaN) || null, age: text(info.age), source: text(info.source) }))
          .sort((a, b) => byName(b.name, a.name)),
      };
  }
  return {};
}

/** The request of the form, or why its JSON is none. */
export function solrRequest({ core, form }: { core: string; form: SolrQueryFormState }) {
  const built = buildSolrQuery(core, form);
  let problem = "";
  if (built.jsonMode) {
    try {
      JSON.parse(form.jsonQuery);
    } catch (error) {
      problem = (error as Error).message;
    }
  }
  return { ...built, problem };
}

export const solrFound = ({ body }: { body: string }) => parseSolrNumFound(body);
