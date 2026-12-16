import { createHmac, randomBytes } from "node:crypto";
import type { Clock } from "../clock.js";
import type { ActingIdentity, Row, ServiceNowClient } from "../servicenow/client.js";
import { sha256 } from "../util.js";

/**
 * Preloaded knowledge (cache-augmented generation).
 *
 * The usual way an agent answers a policy or how-to question is retrieval: search the knowledge base, read what comes
 * back, maybe search again. When the articles a person may read are few and rarely change, it is often faster and
 * cheaper to hand the agent all of them once, at the start of a session, and let it answer every later question from
 * that one block. The model provider's prompt cache then reuses the block instead of reading it again.
 *
 * Three rules keep that safe and worth doing:
 *  1. The pack is read as the person, every time it is built, so it holds only articles ServiceNow lets them read.
 *     Nothing is cached in the gateway, so one person's pack is never handed to another.
 *  2. Only published articles that have not changed recently go in. Drafts and articles edited within the stability
 *     window are left to search_knowledge, and listed by number so the agent knows to search for them.
 *  3. If the person's published articles are too large for one block, there is no pack: the reply says to use
 *     search_knowledge instead.
 *
 * The pack text is byte for byte the same for everyone who can read the same articles, and the envelope marker is
 * derived from its content, so a repeated load is a prompt cache hit at the model provider.
 */

export interface KnowledgePackSettings {
  /** The largest pack, in estimated tokens (characters / 4). Above it the route is retrieval. */
  maxTokens: number;
  /** An article changed less than this many seconds ago is left out of the pack and searched for instead. */
  stableSeconds: number;
  /** How long an agent may keep using a pack before it should load it again. */
  refreshSeconds: number;
  /** The most articles read while building one pack; more than this is treated as too large. */
  maxArticles: number;
}

export const DEFAULT_PACK_SETTINGS: KnowledgePackSettings = { maxTokens: 30_000, stableSeconds: 3600, refreshSeconds: 900, maxArticles: 2000 };

/** An article the person may read that is not in the pack, named so the agent knows what to search for. */
export interface LeftOut {
  number: string;
  title: string;
}

/** One article as it appears in a pack. */
export interface PackedArticle {
  number: string;
  title: string;
  text: string;
}

export type PackRoute =
  | { route: "preload"; articles: PackedArticle[]; tokens: number; hash: string; nonce: string; leftOut: { drafts: LeftOut[]; changingRecently: LeftOut[] }; refreshAfterSeconds: number }
  | { route: "retrieve"; reason: string; tokens: number | null; leftOut: { drafts: LeftOut[]; changingRecently: LeftOut[] } };

const PAGE = 500;
const FIELDS = ["sys_id", "number", "short_description", "text", "workflow_state", "sys_updated_on", "sys_created_on"];

/** Estimates tokens the way most tokenizers average on English text: about four characters each. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Builds preloaded knowledge packs, each read as the person it is for. */
export class KnowledgePacks {
  readonly settings: KnowledgePackSettings;
  private readonly markerKey: Buffer;

  constructor(private readonly clock: Clock, settings: Partial<KnowledgePackSettings> = {}, markerKey: Buffer = randomBytes(32)) {
    this.settings = { ...DEFAULT_PACK_SETTINGS, ...settings };
    this.markerKey = markerKey;
  }

  /** Reads every article the person may see and decides whether to preload them or send the agent to search. */
  async build(client: ServiceNowClient, who: ActingIdentity, replyFields?: string[]): Promise<PackRoute> {
    // The rulebook may trim what a knowledge reply shows; the pack shows no more than a search would.
    const shows = (f: string): boolean => !replyFields || replyFields.includes(f);
    const rows: Row[] = [];
    for (let offset = 0; ; offset += PAGE) {
      const page = await client.query(who, "kb_knowledge", { limit: PAGE, offset, orderBySysId: true, fields: FIELDS });
      rows.push(...page);
      // A live instance drops rows the reader may not see after it has cut the page, so only an empty page is the end.
      if (page.length === 0) break;
      if (rows.length > this.settings.maxArticles) {
        return { route: "retrieve", reason: `You can read more than ${this.settings.maxArticles} articles, too many to preload. Use search_knowledge.`, tokens: null, leftOut: { drafts: [], changingRecently: [] } };
      }
    }
    const now = this.clock.now();
    const drafts: LeftOut[] = [];
    const changing: LeftOut[] = [];
    const kept: PackedArticle[] = [];
    for (const r of rows) {
      const number = r.number ?? "";
      const named = { number, title: shows("short_description") ? r.short_description ?? "" : "" };
      if (r.workflow_state !== "published") { drafts.push(named); continue; }
      const changed = Date.parse(r.sys_updated_on ?? r.sys_created_on ?? "");
      if (Number.isFinite(changed) && now - changed < this.settings.stableSeconds * 1000) { changing.push(named); continue; }
      kept.push({ number, title: shows("short_description") ? r.short_description ?? "" : "", text: shows("text") ? r.text ?? "" : "" });
    }
    kept.sort((a, b) => a.number.localeCompare(b.number));
    drafts.sort((a, b) => a.number.localeCompare(b.number));
    changing.sort((a, b) => a.number.localeCompare(b.number));
    const leftOut = { drafts, changingRecently: changing };
    const body = JSON.stringify(kept);
    const tokens = estimateTokens(body);
    if (tokens > this.settings.maxTokens) {
      return { route: "retrieve", reason: `Your published articles come to about ${tokens} tokens, more than the ${this.settings.maxTokens} that are preloaded. Use search_knowledge.`, tokens, leftOut };
    }
    const hash = sha256(body);
    const nonce = createHmac("sha256", this.markerKey).update(hash).digest("hex").slice(0, 16);
    return { route: "preload", articles: kept, tokens, hash, nonce, leftOut, refreshAfterSeconds: this.settings.refreshSeconds };
  }
}
