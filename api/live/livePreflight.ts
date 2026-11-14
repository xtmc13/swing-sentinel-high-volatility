import type { LeverageMode } from "@contracts/trading";
import type {
  BinanceExchangeInfoResponse,
  BinanceLeverageBracket,
  BinanceMultiAssetsMarginResponse,
  BinanceOpenOrder,
  BinancePositionRisk,
  BinancePositionSideResponse,
} from "./binanceSigned";
import { compareDecimals, type DecimalString } from "./decimal";

export interface LivePreflightClient {
  positionSide(): Promise<BinancePositionSideResponse>;
  multiAssetsMargin(): Promise<BinanceMultiAssetsMarginResponse>;
  positionRisk(symbol?: string): Promise<BinancePositionRisk[]>;
  openOrders(symbol?: string): Promise<BinanceOpenOrder[]>;
  leverageBracket(symbol?: string): Promise<BinanceLeverageBracket[]>;
  exchangeInfo(symbol?: string): Promise<BinanceExchangeInfoResponse>;
}

export interface LiveReconciliationIssue {
  severity: "INFO" | "WARN" | "ERROR" | "CRITICAL";
  status: "OPEN" | "ACKNOWLEDGED" | "RESOLVED";
}

export interface LivePreflightSharedSnapshot {
  positionSide: BinancePositionSideResponse;
  multiAssets: BinanceMultiAssetsMarginResponse;
  positions: BinancePositionRisk[];
  orders: BinanceOpenOrder[];
}

export interface LivePreflightInput {
  client: LivePreflightClient;
  symbol: string;
  allowedSymbols: string[];
  leverageMode: LeverageMode;
  fixedLeverage: number;
  reconciliationIssues: LiveReconciliationIssue[];
  reconciliationSummary?: { severeIssues: number };
  shared?: LivePreflightSharedSnapshot;
  ownedClientOrderIds?: string[];
  managedPositions?: { symbol: string; positionSide?: "LONG" | "SHORT" | null }[];
}

export interface LiveContractFilters {
  tickSize: DecimalString;
  stepSize: DecimalString;
  minQuantity: DecimalString;
  minNotional: DecimalString;
}

export type LivePreflightResult =
  | { ok: false; reasons: string[] }
  | {
      ok: true;
      positionSide: BinancePositionSideResponse;
      multiAssets: BinanceMultiAssetsMarginResponse;
      filters: LiveContractFilters;
      brackets: BinanceLeverageBracket["brackets"];
      leverageBrackets: BinanceLeverageBracket[];
      positionRisk: BinancePositionRisk;
      positions: BinancePositionRisk[];
      orders: BinanceOpenOrder[];
    };

function filterValue(
  contract: BinanceExchangeInfoResponse["symbols"][number],
  filterType: string,
  key: string,
): DecimalString | null {
  const filter = contract.filters.find((candidate) => candidate.filterType === filterType);
  const value = filter?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export async function runLivePreflight(input: LivePreflightInput): Promise<LivePreflightResult> {
  const [positionSide, multiAssets, positions, orders, leverageBrackets, exchangeInfo] = await Promise.all([
    input.shared?.positionSide ?? input.client.positionSide(),
    input.shared?.multiAssets ?? input.client.multiAssetsMargin(),
    input.shared?.positions ?? input.client.positionRisk(),
    input.shared?.orders ?? input.client.openOrders(),
    input.client.leverageBracket(input.symbol),
    input.client.exchangeInfo(input.symbol),
  ]);
  const reasons: string[] = [];
  if (typeof positionSide.dualSidePosition !== "boolean"
    || typeof multiAssets.multiAssetsMargin !== "boolean") {
    reasons.push("账户 positionSide 或 multi-assets 模式响应不完整");
  }
  if (!input.allowedSymbols.includes(input.symbol)) reasons.push(`${input.symbol} 不在主网合约白名单`);
  if (input.leverageMode !== "FIXED" && input.leverageMode !== "ACCOUNT_CONFIGURED") {
    reasons.push("主网禁止使用 SYMBOL_MAX，必须选择 FIXED 或 ACCOUNT_CONFIGURED");
  }
  if (input.leverageMode === "FIXED"
    && (!Number.isInteger(input.fixedLeverage) || input.fixedLeverage < 1)) {
    reasons.push("主网固定杠杆必须为正整数");
  }

  const contract = exchangeInfo.symbols.find((candidate) => candidate.symbol === input.symbol);
  if (!contract) reasons.push("交易所未返回目标合约");
  else {
    if (contract.contractType !== "PERPETUAL" || contract.quoteAsset !== "USDT"
      || contract.marginAsset !== "USDT") {
      reasons.push("仅允许 USDT 本位永续合约");
    }
    if (contract.status !== "TRADING") reasons.push("目标合约当前不可交易");
  }

  const targetPositions = positions.filter((candidate) => candidate.symbol === input.symbol);
  const positionRisk = targetPositions[0];
  if (!positionRisk) reasons.push("缺少目标合约的真实持仓与杠杆数据");
  else {
    const marginType = positionRisk.marginType.toLowerCase();
    if (marginType !== "isolated" && marginType !== "cross") {
      reasons.push("目标合约 marginType 必须为 isolated 或 cross");
    }
    const actualLeverage = Number(positionRisk.leverage);
    if (!Number.isInteger(actualLeverage) || actualLeverage < 1) {
      reasons.push("交易所实际杠杆必须为正整数");
    } else if (input.leverageMode === "FIXED"
      && compareDecimals(positionRisk.leverage, String(input.fixedLeverage)) !== 0) {
      reasons.push("交易所实际杠杆与固定杠杆配置不符");
    }
    if (targetPositions.some((candidate) => compareDecimals(candidate.leverage, positionRisk.leverage) !== 0
      || candidate.marginType.toLowerCase() !== marginType)) {
      reasons.push("目标合约不同 positionSide 的杠杆或 marginType 不一致");
    }
    if (positionSide.dualSidePosition) {
      const longLegs = targetPositions.filter((candidate) => candidate.positionSide === "LONG");
      const shortLegs = targetPositions.filter((candidate) => candidate.positionSide === "SHORT");
      if (targetPositions.length !== 2 || longLegs.length !== 1 || shortLegs.length !== 1) {
        reasons.push("双向模式目标合约必须各有唯一 LONG 和 SHORT positionSide 行");
      }
    }
    if (!positionSide.dualSidePosition
      && targetPositions.some((candidate) => candidate.positionSide !== undefined && candidate.positionSide !== "BOTH")) {
      reasons.push("单向模式目标合约 positionSide 必须为 BOTH");
    }
  }

  const managedPositions = input.managedPositions ?? [];
  const externalPositions = positions.filter((position) => compareDecimals(position.positionAmt, "0") !== 0
    && !managedPositions.some((managed) => managed.symbol === position.symbol
      && (positionSide.dualSidePosition ? managed.positionSide : "BOTH") === position.positionSide));
  if (externalPositions.length > 0) {
    reasons.push(`存在未知外部持仓：${externalPositions.map((position) =>
      `${position.symbol} ${position.positionSide ?? "UNKNOWN"}`).join(",")}`);
  }
  const ownedOrderIds = new Set(input.ownedClientOrderIds ?? []);
  const externalOrders = orders.filter((order) => !ownedOrderIds.has(order.clientOrderId));
  if (externalOrders.length > 0) {
    reasons.push(`存在人工或外部订单：${externalOrders.map((order) => order.clientOrderId).join(",")}`);
  }
  if ((input.reconciliationSummary?.severeIssues ?? 0) > 0
    || input.reconciliationIssues.some((issue) => issue.status !== "RESOLVED"
      && (issue.severity === "CRITICAL" || issue.severity === "ERROR"))) {
    reasons.push("存在未解决的严重对账问题");
  }

  const brackets = leverageBrackets.find((candidate) => candidate.symbol === input.symbol)?.brackets;
  if (!brackets?.length) reasons.push("缺少真实维持保证金档位");
  const filters = contract ? {
    tickSize: filterValue(contract, "PRICE_FILTER", "tickSize"),
    stepSize: filterValue(contract, "LOT_SIZE", "stepSize"),
    minQuantity: filterValue(contract, "LOT_SIZE", "minQty"),
    minNotional: filterValue(contract, "MIN_NOTIONAL", "notional"),
  } : null;
  if (!filters?.tickSize || !filters.stepSize || !filters.minQuantity || !filters.minNotional) {
    reasons.push("合约价格、数量或最小名义价值过滤值不完整");
  }

  if (reasons.length > 0 || !positionRisk || !brackets || !filters?.tickSize
    || !filters.stepSize || !filters.minQuantity || !filters.minNotional) {
    return { ok: false, reasons };
  }
  return {
    ok: true,
    positionSide,
    multiAssets,
    filters: {
      tickSize: filters.tickSize,
      stepSize: filters.stepSize,
      minQuantity: filters.minQuantity,
      minNotional: filters.minNotional,
    },
    brackets,
    leverageBrackets,
    positionRisk,
    positions,
    orders,
  };
}
