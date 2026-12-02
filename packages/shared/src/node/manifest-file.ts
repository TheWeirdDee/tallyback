import { readFileSync } from "node:fs";
import { parseManifest, type DeploymentManifest } from "../manifest";

/** Reads and validates a deployment manifest from disk. Node only: the browser bundle never imports this. */
export function loadManifest(path: string): DeploymentManifest {
  return parseManifest(JSON.parse(readFileSync(path, "utf8")));
}
