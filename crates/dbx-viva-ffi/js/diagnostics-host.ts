// What the web client's diagnostics ask their backend for, which diagnostics.rs answers.

import nebula from "@/lib/graph/profiles/nebulaQueryProfile";
import neo4j from "@/lib/graph/profiles/neo4jQueryProfile";

interface Question {
  id: number;
  method: string;
  args: unknown[];
}

let open: Question[] = [];
let asked = 0;
const waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();

const ask =
  (method: string) =>
  (...args: unknown[]): Promise<any> =>
    new Promise((resolve, reject) => {
      const id = ++asked;
      waiting.set(id, { resolve, reject });
      open.push({ id, method, args });
    });

/** The questions that are open, or "[]". */
export function takeQuestions(): string {
  const taken = open;
  open = [];
  return JSON.stringify(taken);
}

export const unanswered = () => waiting.size;

export function answer(json: string): void {
  for (const { id, value, error } of JSON.parse(json)) {
    const question = waiting.get(id)!;
    waiting.delete(id);
    if (error === undefined) question.resolve(value);
    else question.reject(new Error(error));
  }
}

// In place of @/lib/backend/api.
export const analyzeSqlEditor = ask("analyzeSqlEditor");
export const analyzeSqlReferences = ask("analyzeSqlReferences");
export const findTables = ask("tables");
export const listColumns = ask("columns");

// In place of @/lib/graph/graphQueryProfiles, which finds its profiles through Vite.
const profiles = [neo4j, nebula];
export const graphQueryDatabases = profiles.map((profile) => profile.databaseType);
export const graphQueryProfile = (databaseType: string) => profiles.find((profile) => profile.databaseType === databaseType)!;
export const isGraphQueryDatabase = (databaseType?: string) => profiles.some((profile) => profile.databaseType === databaseType);

// In place of @/lib/mongo/mongoSyntaxDiagnostics. The shell of MongoDB is looked at elsewhere.
export const buildMongoSyntaxDiagnostics = () => [];
