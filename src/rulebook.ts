import { readFileSync } from "node:fs";
import { z } from "zod";
import { matchForm } from "./matchform.js";
import type { RuleDecision, RuleRequest } from "./types.js";

const RuleSchema = z.object({
  id: z.string().min(1),
  effect: z.enum(["allow", "ask", "deny"]),
  actions: z.array(z.string()).min(1),
  tables: z.array(z.string()).min(1),
  scopes: z.array(z.string()).optional(),
  groups: z.array(z.string()).optional(),
  agentApps: z.array(z.string()).optional(),
  fields: z.array(z.string()).optional(),
  valueAllow: z.record(z.string(), z.array(z.string())).optional(),
  /** Values the record must hold now, by field, for the rule to apply. The gateway reads the record as the person and refuses otherwise. */
  currentAllow: z.record(z.string(), z.array(z.string()).min(1)).optional(),
  replyFields: z.array(z.string()).optional(),
  countsAgainstCap: z.boolean().optional(),
});

const RulebookSchema = z.object({
  version: z.string().min(1),
  approverGroups: z.array(z.string()),
  rules: z.array(RuleSchema),
});

export type Rule = z.infer<typeof RuleSchema>;
export type RulebookData = z.infer<typeof RulebookSchema>;

/** Checks a parsed rulebook has the right shape and returns it, or throws. */
export function parseRulebook(data: unknown): RulebookData {
  return RulebookSchema.parse(data);
}

/** Reads and validates a versioned rulebook JSON file. */
export function loadRulebook(path: string): Rulebook {
  return new Rulebook(parseRulebook(JSON.parse(readFileSync(path, "utf8"))));
}

/** True when a priority value means "critical" in any spelling; used so the strict path catches every disguise. */
export function isCriticalPriority(value: string): boolean {
  const m = matchForm(value);
  return m === "1" || m === "01" || m === "p1" || m.includes("critical");
}

/**
 * The rulebook gate. Deny by default; an explicit deny beats any grant; missing data means deny;
 * a write that touches a field or value no rule lists is denied; where an ask and an allow both fit, ask wins.
 */
export class Rulebook {
  constructor(private readonly data: RulebookData) {}

  /** The rulebook version recorded in every audit record. */
  get version(): string {
    return this.data.version;
  }

  /** Groups whose members may approve an `ask` verdict. */
  get approverGroups(): string[] {
    return [...this.data.approverGroups];
  }

  /** Returns allow, ask or deny for one request, with the id of the rule that decided it. */
  check(req: RuleRequest): RuleDecision {
    const out = (verdict: RuleDecision["verdict"], ruleId: string, extra: Partial<RuleDecision> = {}): RuleDecision => ({ verdict, ruleId, rulebookVersion: this.data.version, ...extra });
    if (!req.subject || !req.agentApp || !req.action || !req.resource?.table || !Array.isArray(req.groups)) {
      return out("deny", "default-deny", { reason: "missing-data" });
    }
    const matching = this.data.rules.filter((r) => this.matches(r, req));
    const deny = matching.find((r) => r.effect === "deny");
    if (deny) return out("deny", deny.id, { reason: "explicit-deny" });

    const changes = req.resource.changes ?? {};
    const changed = Object.keys(changes);
    let failure: { id: string; reason: string } | undefined;
    const fits: Rule[] = [];
    for (const r of matching) {
      if (changed.length > 0 && !r.fields) { failure ??= { id: r.id, reason: "field-not-listed" }; continue; }
      const bad = changed.find((f) => !r.fields!.includes(f));
      if (bad !== undefined) { failure ??= { id: r.id, reason: "field-not-listed" }; continue; }
      const badValue = changed.find((f) => r.valueAllow && Object.hasOwn(r.valueAllow, f) && !r.valueAllow[f]!.includes(String(changes[f])));
      if (badValue !== undefined) { failure ??= { id: r.id, reason: "value-not-listed" }; continue; }
      fits.push(r);
    }
    const chosen = fits.find((r) => r.effect === "ask") ?? fits[0];
    if (!chosen) return failure ? out("deny", failure.id, { reason: failure.reason }) : out("deny", "default-deny", { reason: "no-rule" });
    const extra: Partial<RuleDecision> = {};
    if (chosen.replyFields) extra.replyFields = [...chosen.replyFields];
    if (chosen.countsAgainstCap) extra.countsAgainstCap = true;
    if (chosen.currentAllow) extra.currentAllow = Object.fromEntries(Object.entries(chosen.currentAllow).map(([f, v]) => [f, [...v]]));
    return out(chosen.effect, chosen.id, extra);
  }

  private matches(r: Rule, req: RuleRequest): boolean {
    if (!r.actions.includes(req.action) && !r.actions.includes("*")) return false;
    if (!r.tables.includes(req.resource.table) && !r.tables.includes("*")) return false;
    if (r.scopes && (req.resource.scope === undefined || !r.scopes.includes(req.resource.scope))) return false;
    if (r.groups && !r.groups.some((g) => req.groups.includes(g))) return false;
    if (r.agentApps && !r.agentApps.includes(req.agentApp)) return false;
    return true;
  }
}
