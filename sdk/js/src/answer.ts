// LP answers are signed by the LP's Elysium key, the address it is listed under in BiloaRegistry,
// so a relay or proxy between taker and LP cannot change an answer. It can still drop one or
// replace it with a refusal ({ error } is not signed), which a taker handles like a lost answer.
import { type Address, type Hex, type LocalAccount, encodeAbiParameters, keccak256, recoverMessageAddress, toBytes } from "viem";

const DOMAIN = "biloa-lp-answer-v1";

/** The deployment an answer belongs to, so one key's answers on another chain or lock never pass. */
export interface AnswerScope {
  chainId: number;
  lock: Address;
}

/**
 * What the LP signs: the deployment, the path, the exact request bytes and the answer's JSON text
 * as JSON.stringify writes it (an LP in another language must write the same text).
 */
export function answerDigest(scope: AnswerScope, path: string, request: Uint8Array | string, answer: string): Hex {
  const req = typeof request === "string" ? toBytes(request) : request;
  return keccak256(
    encodeAbiParameters(
      [{ type: "string" }, { type: "uint256" }, { type: "address" }, { type: "string" }, { type: "bytes32" }, { type: "bytes32" }],
      [DOMAIN, BigInt(scope.chainId), scope.lock, path, keccak256(req), keccak256(toBytes(answer))],
    ),
  );
}

/** The answer with `lpSig` added; the signature covers the answer's JSON text without it. */
export async function signAnswer(account: LocalAccount, scope: AnswerScope, path: string, request: Uint8Array | string, answer: object): Promise<object> {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) throw new Error("answer is not an object");
  if ("lpSig" in answer) throw new Error("answer already carries lpSig");
  const lpSig = await account.signMessage({ message: { raw: answerDigest(scope, path, request, JSON.stringify(answer)) } });
  return { ...answer, lpSig };
}

/**
 * Checks `lpSig` on a parsed answer and returns the answer without it. `expect` names the LP that
 * must have signed, from the answer itself when the caller learns it there (a quote names its LP).
 */
export async function checkAnswer(
  scope: AnswerScope,
  path: string,
  request: string,
  res: unknown,
  expect: (answer: Record<string, unknown>) => Address | undefined,
): Promise<Record<string, unknown>> {
  if (!res || typeof res !== "object" || Array.isArray(res)) throw new Error("LP answer is not an object");
  const { lpSig, ...answer } = res as Record<string, unknown>;
  if (typeof lpSig !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(lpSig)) throw new Error("LP answer is not signed");
  const lp = expect(answer);
  if (!lp) throw new Error("LP answer names no LP to check it against");
  const signer = await recoverMessageAddress({ message: { raw: answerDigest(scope, path, request, JSON.stringify(answer)) }, signature: lpSig as Hex });
  if (signer.toLowerCase() !== lp.toLowerCase()) throw new Error("LP answer signature does not verify");
  return answer;
}
