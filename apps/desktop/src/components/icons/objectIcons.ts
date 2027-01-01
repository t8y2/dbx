import { Braces, Clock, Database, DatabasePlus, Eye, FileCode, FolderClosed, Layers, Link2, ListTree, Package, ScrollText, Table, Zap } from "@lucide/vue";

export const objectIcons = {
  DATABASE: { icon: Database, colorClass: "text-yellow-500" },
  TABLE: { icon: Table, colorClass: "text-green-500" },
  VIEW: { icon: Eye, colorClass: "text-purple-500" },
  MATERIALIZED_VIEW: { icon: Eye, colorClass: "text-indigo-500" },
  PROCEDURE: { icon: ScrollText, colorClass: "text-blue-500" },
  FUNCTION: { icon: Braces, colorClass: "text-amber-500" },
  TRIGGER: { icon: Zap, colorClass: "text-orange-300" },
  SEQUENCE: { icon: ListTree, colorClass: "text-emerald-500" },
  EVENT: { icon: Clock, colorClass: "text-orange-400" },
  PACKAGE: { icon: Package, colorClass: "text-cyan-500" },
  PACKAGE_BODY: { icon: FileCode, colorClass: "text-cyan-400" },
  TYPE: { icon: Braces, colorClass: "text-violet-500" },
  TYPE_BODY: { icon: FileCode, colorClass: "text-violet-400" },
  SYNONYM: { icon: Link2, colorClass: "text-sky-500" },
  SCHEMA: { icon: FolderClosed, colorClass: "text-amber-500" },
  CATALOG: { icon: Layers, colorClass: "text-blue-500" },
  NEW_DATABASE: { icon: DatabasePlus, colorClass: "text-yellow-500" },
} as const;

export type ObjectIconKind = keyof typeof objectIcons;
