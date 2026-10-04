import type { KnowledgeSource } from "../types";
import { conversationsSource } from "./conversations";
import { crmSource } from "./crm";
import { documentsSource } from "./documents";
import { gcalSource } from "./gcal";
import { gmailSource } from "./gmail";
import { healthSource } from "./health";
import { memoriesSource } from "./memories";
import { reposSource } from "./repos";

/** Every built-in source, in ingest order (cheap DB-backed ones first). */
export const defaultSources: KnowledgeSource[] = [memoriesSource, conversationsSource, crmSource, healthSource, gcalSource, gmailSource, reposSource, documentsSource];

export { conversationsSource, crmSource, documentsSource, gcalSource, gmailSource, healthSource, memoriesSource, reposSource };
