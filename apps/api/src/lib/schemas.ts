import { z } from "zod";

export const addressSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, "Enter a valid wallet address.");
export const hash32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "Expected a 32-byte hex value.");
export const rawAmount = z
  .string()
  .regex(/^(0|[1-9]\d{0,77})$/, "Expected a non-negative integer in base units.");
export const uuid = z.string().uuid();
export const isoDate = z.string().datetime({ offset: true });
export const chainIdSchema = z.coerce.number().int().positive();

export const pagination = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().max(512).optional(),
});

export const meta = z.object({ requestId: z.string() }).passthrough();

export const envelope = <T extends z.ZodType>(data: T) => z.object({ data, meta });
export const errorEnvelope = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    requestId: z.string(),
    fieldErrors: z.record(z.string(), z.string()).optional(),
    retryAfterSeconds: z.number().optional(),
  }),
});

export const wid = z.object({ wid: uuid });

/** Public view of a chain transaction reference. */
export const txRef = z.object({
  chainId: z.number(),
  txHash: hash32,
  blockNumber: z.string(),
  explorerUrl: z.string().url(),
});
