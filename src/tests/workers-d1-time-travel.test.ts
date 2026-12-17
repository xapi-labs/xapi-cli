import { describe, expect, test } from "bun:test";
import {
  buildD1TimeTravelRestoreCommand,
  inspectD1TimeTravel,
  normalizeTimeTravelTimestamp,
  restoreD1TimeTravel,
} from "../workers-d1-time-travel.ts";

const opts = { apiHost: "api.test.xapi.to", apiKey: "test" };
const activeD1 = [
  { id: "res-d1-1", bindingName: "DB", type: "D1_DATABASE", status: "ACTIVE", providerResourceId: "cf-db-1" },
];

describe("normalizeTimeTravelTimestamp", () => {
  test("converts Unix epoch seconds (9-11 digits) to ISO 8601 UTC", () => {
    expect(normalizeTimeTravelTimestamp("1766000000")).toBe(
      new Date(1766000000 * 1000).toISOString(),
    );
    expect(normalizeTimeTravelTimestamp(" 1700000000 ")).toBe(
      "2023-11-14T22:13:20.000Z",
    );
  });

  test("preserves valid ISO 8601 / RFC 3339 timestamps with timezone", () => {
    expect(normalizeTimeTravelTimestamp("2026-12-18T00:00:00Z")).toBe(
      "2026-12-18T00:00:00Z",
    );
    expect(normalizeTimeTravelTimestamp("2026-12-18T08:00:00+08:00")).toBe(
      "2026-12-18T08:00:00+08:00",
    );
  });

  test("rejects missing timezone, short numbers, and malformed dates", () => {
    expect(() => normalizeTimeTravelTimestamp("")).toThrow(/empty/i);
    expect(() => normalizeTimeTravelTimestamp("2026")).toThrow(/Invalid timestamp/i);
    expect(() => normalizeTimeTravelTimestamp("2026-12-18 00:00:00")).toThrow(/Invalid timestamp/i);
    expect(() => normalizeTimeTravelTimestamp("not-a-date")).toThrow(/Invalid timestamp/i);
  });
});

describe("inspectD1TimeTravel", () => {
  test("fetches bookmark with normalized Unix timestamp and formats restoreCommand", async () => {
    let seenTimestamp: string | undefined;
    const result = await inspectD1TimeTravel(
      {
        async listWorkerResources() {
          return activeD1;
        },
        async getWorkerD1TimeTravelBookmark(_o, workerId, env, resourceId, ts) {
          expect(workerId).toBe("w-1");
          expect(env).toBe("preview");
          expect(resourceId).toBe("res-d1-1");
          seenTimestamp = ts;
          return {
            resourceId,
            bindingName: "DB",
            databaseId: "cf-db-1",
            bookmark: "00000010-00000001-00004f8a-abc",
            timestamp: ts ?? null,
          };
        },
      },
      opts,
      { workerId: "w-1", environment: "preview", bindingName: "DB", timestamp: "1766000000" },
    );

    expect(seenTimestamp).toBe(new Date(1766000000 * 1000).toISOString());
    expect(result.bookmark).toBe("00000010-00000001-00004f8a-abc");
    expect(result.restoreCommand).toBe(
      buildD1TimeTravelRestoreCommand({
        workerId: "w-1",
        environment: "preview",
        bindingName: "DB",
        bookmark: "00000010-00000001-00004f8a-abc",
      }),
    );
  });
});

describe("restoreD1TimeTravel", () => {
  test("requires exactly one of bookmark or timestamp", async () => {
    const api = {
      async listWorkerResources() {
        return activeD1;
      },
      async restoreWorkerD1TimeTravel() {
        throw new Error("should not call API");
      },
    };
    await expect(
      restoreD1TimeTravel(api, opts, {
        workerId: "w-1",
        environment: "preview",
        bindingName: "DB",
        yes: true,
      }),
    ).rejects.toThrow(/exactly one of --bookmark or --timestamp/i);

    await expect(
      restoreD1TimeTravel(api, opts, {
        workerId: "w-1",
        environment: "preview",
        bindingName: "DB",
        bookmark: "bm-1",
        timestamp: "2026-12-18T00:00:00Z",
        yes: true,
      }),
    ).rejects.toThrow(/exactly one of --bookmark or --timestamp/i);
  });

  test("blocks non-interactive restore without --yes before calling API", async () => {
    let calls = 0;
    const warnings: string[] = [];
    await expect(
      restoreD1TimeTravel(
        {
          async listWorkerResources() {
            return activeD1;
          },
          async restoreWorkerD1TimeTravel() {
            calls++;
            return {};
          },
        },
        opts,
        {
          workerId: "w-1",
          environment: "production",
          bindingName: "DB",
          bookmark: "bm-1",
          nonInteractive: true,
          onWarning: (msg) => warnings.push(msg),
        },
      ),
    ).rejects.toThrow(/without explicit confirmation/i);
    expect(calls).toBe(0);
    expect(warnings[0]).toContain("overwrites the database in place");
  });

  test("honors interactive confirm rejection and executes on approval with undoCommand", async () => {
    let calls = 0;
    let lastBody: Record<string, unknown> | undefined;
    const api = {
      async listWorkerResources() {
        return activeD1;
      },
      async restoreWorkerD1TimeTravel(_o: any, _w: string, _e: string, _r: string, input: any) {
        calls++;
        lastBody = input;
        return {
          resourceId: "res-d1-1",
          bindingName: "DB",
          restoredBookmark: "bm-restored",
          previousBookmark: "bm-undo",
          message: "Database restored",
          warning: "In-flight queries were cancelled.",
        };
      },
    };

    await expect(
      restoreD1TimeTravel(api, opts, {
        workerId: "w-1",
        environment: "preview",
        bindingName: "DB",
        bookmark: "bm-1",
        isInteractive: true,
        confirm: async () => false,
      }),
    ).rejects.toThrow(/cancelled/i);
    expect(calls).toBe(0);

    const result = await restoreD1TimeTravel(api, opts, {
      workerId: "w-1",
      environment: "preview",
      bindingName: "DB",
      timestamp: "1766000000",
      isInteractive: true,
      confirm: async () => true,
    });
    expect(calls).toBe(1);
    expect(lastBody).toEqual({
      timestamp: new Date(1766000000 * 1000).toISOString(),
      confirm: true,
    });
    expect(result.restoredBookmark).toBe("bm-restored");
    expect(result.previousBookmark).toBe("bm-undo");
    expect(result.undoCommand).toContain("--bookmark bm-undo");
  });
});
