import { describe, expect, it } from "vitest";
import { BinanceSignedError } from "./binanceSigned";
import { sanitizedErrorMessage } from "./errorDiagnostics";

describe("sanitized error diagnostics", () => {
  it("preserves only signed-request fields from a Binance error", () => {
    const error = new BinanceSignedError(
      "Binance GET /fapi/v2/account request failed with status 400 (code -1021) api-key signature=secret body=private",
      { status: 400, code: -1021 },
    );

    expect(sanitizedErrorMessage(error, "POSITION_MANAGEMENT"))
      .toBe("stage=POSITION_MANAGEMENT method=GET path=/fapi/v2/account status=400 code=-1021");
  });

  it("drops arbitrary error messages and accepts only an exact sanitized diagnostic", () => {
    expect(sanitizedErrorMessage(new Error("api-key signature=secret"), "PREFLIGHT")).toBe("stage=PREFLIGHT");
    expect(sanitizedErrorMessage(new Error("stage=PREFLIGHT method=GET path=/fapi/v2/account status=400 code=-1021"), "ENGINE"))
      .toBe("stage=ENGINE method=GET path=/fapi/v2/account status=400 code=-1021");
  });
});
