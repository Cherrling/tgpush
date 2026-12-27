import { describe, expect, it } from "vitest";

import { bindChat } from "../src/kv";
import { MemoryKV } from "./helpers";

describe("bindChat token rotation", () => {
  it("keeps the existing token when deleting it fails", async () => {
    const kv = new MemoryKV();
    await kv.put("token:old-token", "12345");
    await kv.put("chat:12345", "old-token");
    const originalDelete = kv.delete.bind(kv);
    let deleteCalls = 0;
    kv.delete = async (key) => {
      if (key === "token:old-token") {
        deleteCalls += 1;
        throw new Error("KV delete failed");
      }
      return originalDelete(key);
    };

    await expect(
      bindChat(kv as unknown as KVNamespace, 12345, "old-token"),
    ).rejects.toThrow(
      "KV delete failed",
    );

    expect(deleteCalls).toBe(3);
    expect(kv.values.get("token:old-token")).toBe("12345");
    expect(kv.values.get("chat:12345")).toBe("old-token");
    expect(
      [...kv.values.keys()].filter((key) => key.startsWith("token:")),
    ).toEqual(["token:old-token"]);
  });

  it("removes the old token and cleans up the replacement if the chat write fails", async () => {
    const kv = new MemoryKV();
    await kv.put("token:old-token", "12345");
    await kv.put("chat:12345", "old-token");
    const originalPut = kv.put.bind(kv);
    kv.put = async (key, value) => {
      if (key === "chat:12345") {
        throw new Error("KV put failed");
      }
      return originalPut(key, value);
    };

    await expect(
      bindChat(kv as unknown as KVNamespace, 12345, "old-token"),
    ).rejects.toThrow(
      "KV put failed",
    );

    expect(kv.values.get("token:old-token")).toBeUndefined();
    expect(kv.values.get("chat:12345")).toBe("old-token");
    expect(
      [...kv.values.keys()].filter((key) => key.startsWith("token:")),
    ).toEqual([]);
  });
});
