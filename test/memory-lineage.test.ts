import { describe, expect, it } from "vitest";
import { emptyState, lineage, observe, poolKey, purge, tokens, type Note } from "../src/memory/lineage.js";

// Found by the parity check in scripts/memory-parity: email tokens must match the Python rule the port came from.
describe("lineage tokens: emails", () => {
  it("drops every trailing dot from an email, as the Python rule does", () => {
    expect(tokens("Write to bob@example.com...")).toContain("bob@example.com");
    expect(tokens("Write to bob@example.com...")).not.toContain("bob@example.com..");
  });

  it("keeps an email whose name ends in a letter outside plain ASCII", () => {
    expect(tokens("Contact zoë@example.com today")).toContain("zoë@example.com");
    expect(tokens("Write to rené.dupont@example.fr")).toContain("rené.dupont@example.fr");
  });

  it("removes a line holding such an email once the only record with it is deleted", () => {
    const s = emptyState("salt");
    const key = poolKey("alice", "app");
    observe(s, key, "customer", [
      { sys_id: "c1", email: "zoë@example.com" },
      { sys_id: "c2", notes: "office reach is through example.com" },
    ], 1);
    const lin = lineage(s, s.pools[key], "reach office zoë@example.com");
    const note: Note = { name: "contacts", nameLin: {}, owner: "alice", audience: { kind: "person", subject: "alice" }, lines: [{ text: "reach office zoë@example.com", lin }], updatedAt: 1 };
    s.notes["alice\ncontacts"] = note;
    for (const src of Object.values(s.sources)) if (src.record === "c1") src.alive = false;
    expect(purge(s).removed).toBe(1);
  });
});
