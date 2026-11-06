import type { Candle, CandleInterval } from "@contracts/trading";
import {
  CandleService,
  type CandleHealth,
  type ClosedCandleListener,
} from "./candleService";

export interface CandleReader {
  getCandles(symbol: string, interval: CandleInterval, limit: number): Promise<Candle[]>;
}

export interface CandleProvider extends CandleReader {
  onClosed(listener: ClosedCandleListener): () => void;
  getHealth(symbol: string): CandleHealth;
}

export const candleService = new CandleService();
