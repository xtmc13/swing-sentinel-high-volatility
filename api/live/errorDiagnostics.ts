type DiagnosticMethod = "GET" | "POST" | "PUT" | "DELETE";

interface DiagnosticDetails {
  method?: DiagnosticMethod;
  path?: string;
  status?: number;
  code?: number;
}

const METHODS = new Set(["GET", "POST", "PUT", "DELETE"]);

function method(value: unknown): DiagnosticMethod | undefined {
  return typeof value === "string" && METHODS.has(value) ? value as DiagnosticMethod : undefined;
}

function path(value: unknown): string | undefined {
  return typeof value === "string" && /^\/fapi\/[A-Za-z0-9/]+$/.test(value) ? value : undefined;
}

function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

function objectDetails(error: unknown): DiagnosticDetails {
  if (typeof error !== "object" || error === null) return {};
  const record = error as Record<string, unknown>;
  const parsed = {
    method: method(record.method),
    path: path(record.path),
    status: integer(record.status),
    code: integer(record.code),
  };
  return Object.fromEntries(Object.entries(parsed).filter(([, value]) => value !== undefined));
}

function messageDetails(error: unknown): DiagnosticDetails {
  if (typeof error !== "object" || error === null || !("message" in error)
    || typeof (error as { message: unknown }).message !== "string") return {};
  const message = (error as { message: string }).message;
  const signed = /^Binance (GET|POST|PUT|DELETE) (\/fapi\/[A-Za-z0-9/]+) request failed with status (\d+)(?: \(code (-?\d+)\))?/.exec(message);
  if (signed) {
    return {
      method: signed[1] as DiagnosticMethod,
      path: signed[2],
      status: Number(signed[3]),
      ...(signed[4] === undefined ? {} : { code: Number(signed[4]) }),
    };
  }
  const diagnostic = /^stage=[A-Z][A-Z_]*(?: method=(GET|POST|PUT|DELETE))?(?: path=(\/fapi\/[A-Za-z0-9/]+))?(?: status=(\d+))?(?: code=(-?\d+))?$/.exec(message);
  if (!diagnostic) return {};
  return {
    method: diagnostic[1] as DiagnosticMethod | undefined,
    path: diagnostic[2],
    status: diagnostic[3] === undefined ? undefined : Number(diagnostic[3]),
    code: diagnostic[4] === undefined ? undefined : Number(diagnostic[4]),
  };
}

export function sanitizedErrorMessage(error: unknown, stage: string): string {
  const safeStage = /^[A-Z][A-Z_]*$/.test(stage) ? stage : "UNKNOWN_STAGE";
  const details = { ...messageDetails(error), ...objectDetails(error) };
  return [
    `stage=${safeStage}`,
    details.method ? `method=${details.method}` : null,
    details.path ? `path=${details.path}` : null,
    details.status !== undefined ? `status=${details.status}` : null,
    details.code !== undefined ? `code=${details.code}` : null,
  ].filter((part) => part !== null).join(" ");
}
