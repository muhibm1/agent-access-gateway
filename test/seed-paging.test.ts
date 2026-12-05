import { describe, expect, it } from "vitest";
import type { ActingIdentity, QuerySpec, Row, ServiceNowClient } from "../src/servicenow/client.js";
import { listAll } from "../src/ops/seed.js";

describe("seed paging on a live instance", () => {
  it("keeps reading after a short page, because the instance drops hidden rows after cutting the page", async () => {
    const pages: Row[][] = [[{ sys_id: "a" }], [{ sys_id: "b" }, { sys_id: "c" }], []];
    const seen: QuerySpec[] = [];
    const client = { query: async (_w: ActingIdentity, _t: string, spec: QuerySpec) => { seen.push(spec); return pages.shift() ?? []; } } as unknown as ServiceNowClient;
    const rows = await listAll(client, {} as ActingIdentity, "sys_user_role", ["sys_id"]);
    expect(rows.map((r) => r.sys_id)).toEqual(["a", "b", "c"]);
    expect(seen.every((s) => s.orderBySysId === true)).toBe(true);
    expect(seen.map((s) => s.offset)).toEqual([0, 500, 1000]);
  });
});
