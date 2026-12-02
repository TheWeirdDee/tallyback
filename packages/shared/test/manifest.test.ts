import { describe, expect, it } from "vitest";
import { assertManifestAllowed, type DeploymentManifest } from "../src";

const m = (kind: DeploymentManifest["kind"]) => ({ kind }) as DeploymentManifest;

describe("assertManifestAllowed", () => {
  it("refuses a harness deployment in production", () => {
    expect(() => assertManifestAllowed("production", m("isolated-test"))).toThrow(/isolated-test/);
  });

  it("allows the public testnet deployment in production and any deployment elsewhere", () => {
    expect(() => assertManifestAllowed("production", m("testnet"))).not.toThrow();
    expect(() => assertManifestAllowed("development", m("isolated-test"))).not.toThrow();
    expect(() => assertManifestAllowed("test", m("isolated-test"))).not.toThrow();
  });
});
