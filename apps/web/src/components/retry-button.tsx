"use client";

import { useState } from "react";
import { encodeFunctionData } from "viem";
import { LASNA_ID } from "@tallyback/shared";
import { invoiceCoordinatorAbi } from "@tallyback/shared/abi";
import { Button } from "./ui";
import { useDeployment } from "../lib/deployment";
import { describeWalletError, useWalletTx } from "../lib/wallet-tx";

/**
 * Asks the coordinator to request delivery of a recorded operation again. The payload, amount and
 * recipient are immutable, so this can never change who gets paid. The caller's wallet signs it.
 */
export function RetryOperationButton({ opId }: { opId: string }) {
  const { coordinator } = useDeployment();
  const sendTx = useWalletTx();
  const [state, setState] = useState<{
    kind: "idle" | "busy" | "done" | "error";
    message?: string;
  }>({ kind: "idle" });
  return (
    <div className="space-y-2">
      <Button
        variant="secondary"
        disabled={!coordinator}
        loading={state.kind === "busy"}
        onClick={async () => {
          setState({ kind: "busy" });
          try {
            const r = await sendTx({
              chainId: LASNA_ID,
              to: coordinator!,
              data: encodeFunctionData({
                abi: invoiceCoordinatorAbi,
                functionName: "retryOperation",
                args: [opId as `0x${string}`],
              }),
            });
            setState(
              r.status === "success"
                ? {
                    kind: "done",
                    message: "Retry requested. The original settlement decision will not change.",
                  }
                : {
                    kind: "error",
                    message:
                      "The retry was rejected by the contract. It may be too early or outside the allowed retry budget.",
                  },
            );
          } catch (e) {
            setState({ kind: "error", message: describeWalletError(e, LASNA_ID).message });
          }
        }}
      >
        Retry the recorded action
      </Button>
      {state.message ? (
        <p
          role={state.kind === "error" ? "alert" : "status"}
          className={`text-sm ${state.kind === "error" ? "font-medium text-red" : "text-ink-2"}`}
        >
          {state.message}
        </p>
      ) : null}
    </div>
  );
}
