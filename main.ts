import { runBars } from './vendor/makefun-bars.ts';

const symbols = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'] as const;
type SymbolName = typeof symbols[number];
type Volume = bigint | number | string | null;
type Bar = { symbol?: string; volume?: Volume; vol?: Volume; v?: Volume; base_volume?: Volume; quote_volume?: Volume };
type State = {
  warmingUp: boolean; cash: bigint; equity: bigint;
  positions: Map<string, { qty: bigint; cost: bigint }>;
  close(symbol: string): bigint | null;
  value(symbol: string, qty: bigint, price?: bigint): bigint;
  weightRoom(symbol: string): bigint;
  clientId(): string;
};
type Order = { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: 100 } | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: 100 };
type Average = { span: number; count: number; sum: number; current: number | null; previous: number | null };
const makeAverage = (span: number): Average => ({ span, count: 0, sum: 0, current: null, previous: null });
const averages = new Map<SymbolName, { fast: Average; slow: Average }>(symbols.map(s => [s, { fast: makeAverage(8), slow: makeAverage(21) }]));

function advance(avg: Average, price: number): void {
  avg.previous = avg.current;
  avg.count += 1;
  if (avg.count <= avg.span) {
    avg.sum += price;
    if (avg.count === avg.span) avg.current = avg.sum / avg.span;
  } else if (avg.current !== null) {
    const alpha = 2 / (avg.span + 1);
    avg.current = alpha * price + (1 - alpha) * avg.current;
  }
}

function findBar(batch: unknown, symbol: string): Bar | null {
  if (!batch || typeof batch !== 'object') return null;
  const lookup = (source: unknown): Bar | null => {
    if (Array.isArray(source)) return source.find(item => item && item.symbol === symbol) ?? null;
    if (source instanceof Map) {
      const item = source.get(symbol);
      return item && typeof item === 'object' ? item as Bar : null;
    }
    if (source && typeof source === 'object') {
      const item = (source as Record<string, unknown>)[symbol];
      return item && typeof item === 'object' ? item as Bar : null;
    }
    return null;
  };
  if (Array.isArray(batch) || batch instanceof Map) return lookup(batch);
  const record = batch as Record<string, unknown>;
  // A present bars container takes precedence, including when a symbol is absent.
  if (Array.isArray(record.bars) || record.bars instanceof Map) return lookup(record.bars);
  return lookup(record.bars) ?? lookup(record);
}

function liquid(bar: Bar | null, anyBar: boolean): boolean {
  if (!bar) return !anyBar;
  for (const raw of [bar.volume, bar.vol, bar.v, bar.base_volume, bar.quote_volume]) {
    if (raw === undefined || raw === null) continue;
    if (typeof raw === 'bigint') return raw > 0n;
    if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0;
    if (typeof raw === 'string') {
      const value = raw.trim();
      if (!value) return false;
      if (/^-?\d+$/.test(value)) return BigInt(value) > 0n;
      const number = Number(value);
      return Number.isFinite(number) && number > 0;
    }
    return false;
  }
  return true;
}

const minimum = 1_000_000n;
const lesser = (a: bigint, b: bigint) => a < b ? a : b;

await runBars({
  onBatch(state: State, batch: unknown): Order[] {
    const closes = new Map<SymbolName, bigint | null>();
    const bars = new Map<SymbolName, Bar | null>();
    for (const symbol of symbols) {
      const close = state.close(symbol);
      closes.set(symbol, close);
      bars.set(symbol, findBar(batch, symbol));
      if (close !== null) {
        const pair = averages.get(symbol)!;
        advance(pair.fast, Number(close));
        advance(pair.slow, Number(close));
      }
    }
    if (state.warmingUp) return [];

    const sells: Order[] = [];
    const buys: Order[] = [];
    let positions = [...state.positions.values()].filter(p => p && p.qty > 0n).length;
    for (const symbol of symbols) {
      if (sells.length >= 16) break;
      const position = state.positions.get(symbol);
      const close = closes.get(symbol) ?? null;
      if (!position || position.qty <= 0n || close === null) continue;
      const { fast, slow } = averages.get(symbol)!;
      const falling = fast.current !== null && slow.current !== null && fast.current < slow.current;
      const value = position.cost > 0n ? state.value(symbol, position.qty, close) : 0n;
      const exit = position.cost > 0n && (value * 100n >= position.cost * 150n || value * 100n <= position.cost * 80n);
      if (falling || exit) sells.push({ side: 'sell', client_id: state.clientId(), symbol, qty: position.qty.toString(), max_slippage_bps: 100 });
    }

    let cash = state.cash > 0n ? state.cash : 0n;
    const target = state.equity > 0n ? lesser(state.equity / 7n, state.equity * 25n / 100n) : 0n;
    const anyBar = [...bars.values()].some(bar => bar !== null);
    for (const symbol of symbols) {
      if (sells.length + buys.length >= 16 || positions >= 10) break;
      const position = state.positions.get(symbol);
      if ((position && position.qty > 0n) || closes.get(symbol) == null || !liquid(bars.get(symbol) ?? null, anyBar)) continue;
      const { fast, slow } = averages.get(symbol)!;
      if (fast.previous === null || slow.previous === null || fast.current === null || slow.current === null || !(fast.previous <= slow.previous && fast.current > slow.current)) continue;
      const room = state.weightRoom(symbol);
      if (room < minimum) continue;
      const amount = lesser(lesser(target, cash * 9985n / 10000n), room);
      if (amount < minimum) continue;
      buys.push({ side: 'buy', client_id: state.clientId(), symbol, notional_quote_units: amount.toString(), max_slippage_bps: 100 });
      const cost = amount + (amount * 15n + 9999n) / 10000n;
      cash = cash > cost ? cash - cost : 0n;
      positions += 1;
    }
    return [...sells, ...buys];
  },
});
