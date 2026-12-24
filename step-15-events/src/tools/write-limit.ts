import { getUserState } from "../state";
import { WRITE_LIMIT } from "../state/user-state";
import type { TenantContext } from "../tenant";
import { stateUnavailable, toolError } from "./result";

// Step 11, prompt 5: the write limit. Every tool that changes anything starts with
//
//   const refusal = await refuseOverLimit(tenant);
//   if (refusal) return refusal;
//
// before its role check and before it touches any data. test/write-limit.test.ts calls every tool
// that isn't marked read-only with the limit used up, so a new write tool can't forget it.
//
// It returns null when the call may go on, or the error to give the model. The count lives in the
// user's Durable Object, so it is exact, and it is per user in each company, like the draft.
export async function refuseOverLimit(tenant: TenantContext) {
  try {
    const result = await getUserState(tenant).countWrite();
    if (result.allowed) return null;
    const seconds = result.retryAfterSeconds;
    return toolError(
      `Write limit reached: at most ${WRITE_LIMIT.calls} changes per user in any ${WRITE_LIMIT.windowMs / 1000} seconds. Nothing was changed by this call. ` +
        `Try again in ${seconds} second${seconds === 1 ? "" : "s"}. Retrying sooner won't work. ` +
        "Tools that only read still work. Tell the user about the wait if they are expecting this change.",
    );
  } catch (error) {
    // If the count can't be checked, the write is refused: a limit that switches itself off when
    // something breaks isn't a limit.
    return stateUnavailable(error, "nothing was changed by this call");
  }
}
