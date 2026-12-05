import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { PublicClient } from "viem";
import {
  DEPOSIT_RECEIVED_TOPIC,
  OPERATION_APPLIED_TOPIC,
  LASNA,
  LASNA_ID,
  type DeploymentManifest,
} from "@tallyback/shared";
import { checkSubscriptions } from "../src/health";

const manifest = JSON.parse(
  readFileSync(new URL("../../../deployments/testnet.json", import.meta.url), "utf8"),
) as DeploymentManifest;
const paymentFilters = [manifest.base, manifest.unichain].flatMap((chain) =>
  [DEPOSIT_RECEIVED_TOPIC, OPERATION_APPLIED_TOPIC].map((topic) => ({
    ChainId: chain.chainId,
    Contract: chain.escrow.address,
    Topics: [topic],
    Configs: [{ Contract: manifest.lasna.coordinator.address, Active: true }],
  })),
);
const cron = {
  ChainId: LASNA_ID,
  Contract: LASNA.cronEmitter,
  Topics: [manifest.lasna.cron.topic0],
  Configs: [{ Contract: manifest.lasna.coordinator.address, Active: true }],
};
const client = (filters: unknown[]): PublicClient =>
  ({ request: async () => ({ topicFilters: filters }) }) as unknown as PublicClient;

describe("subscription health respects the coordinator cron setting", () => {
  it("requires all four payment filters even when cron is off", async () => {
    expect(await checkSubscriptions(client(paymentFilters), manifest, false)).toBe("confirmed");
    expect(await checkSubscriptions(client(paymentFilters.slice(1)), manifest, false)).toBe(
      "missing",
    );
  });
  it("requires the cron filter only when cron is enabled", async () => {
    expect(await checkSubscriptions(client(paymentFilters), manifest, true)).toBe("missing");
    expect(await checkSubscriptions(client([...paymentFilters, cron]), manifest, true)).toBe(
      "confirmed",
    );
  });
  it("reads the TopicFilters casing the Lasna RPC actually returns", async () => {
    const lasna = { request: async () => ({ Version: 1, TopicFilters: paymentFilters }) };
    expect(await checkSubscriptions(lasna as unknown as PublicClient, manifest, false)).toBe(
      "confirmed",
    );
  });
  it("does not accept inactive subscriptions", async () => {
    const inactive = paymentFilters.map((f) => ({
      ...f,
      Configs: [{ Contract: manifest.lasna.coordinator.address, Active: false }],
    }));
    expect(await checkSubscriptions(client(inactive), manifest, false)).toBe("missing");
  });
  it("reports unknown when the RPC is unsupported or malformed", async () => {
    const failing = {
      request: async () => {
        throw new Error("unsupported");
      },
    } as unknown as PublicClient;
    expect(await checkSubscriptions(failing, manifest, true)).toBe("unknown");
    expect(
      await checkSubscriptions(
        { request: async () => ({}) } as unknown as PublicClient,
        manifest,
        true,
      ),
    ).toBe("unknown");
  });
});
