// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
export const expandedModels = [
  "ema_cross",
  "rsi_mean_reversion",
  "bollinger_bands",
  "macd_momentum",
  "donchian_breakout",
] as const;
export const declarationSchema = z
  .strictObject({
    signal: z.enum(expandedModels),
    filters: z
      .array(z.enum(["adx_trend", "volume"]))
      .max(2)
      .default([]),
    atr_stop: z.boolean().default(false),
    adx_threshold: z.number().min(5).max(60).default(25),
    volume_multiplier: z.number().min(0.1).max(10).default(1),
    atr_multiple: z.number().min(0.5).max(10).default(2),
    topology: z.literal("single_tab").default("single_tab"),
  })
  .refine((x) => new Set(x.filters).size === x.filters.length, "Duplicate filters");
export type Declaration = z.output<typeof declarationSchema>;
export type Bar = { close: number; high: number; low: number; volume?: number };
/** All indicators use completed prefixes. EMA uses a first-close seed; RSI/ATR/ADX use Wilder smoothing.
 * The optional ATR fixture uses a hypothetical entry signal close, while the native template
 * uses the actual executed EntryPrice. A signal fixture cannot attest to actual ATR execution. */
export function declarationSignals(raw: unknown, bars: readonly Bar[], fast: number, slow: number) {
  const d = declarationSchema.parse(raw);
  if (!Number.isInteger(fast) || fast < 2 || !Number.isInteger(slow) || slow <= fast || slow > 200)
    throw new Error("Invalid periods");
  const closes = bars.map((b) => b.close);
  const ema = (a: readonly number[], n: number) => {
    let v = a[0] ?? 0;
    for (let j = 1; j < a.length; j++) v += (2 / (n + 1)) * (a[j]! - v);
    return v;
  };
  const mean = (a: readonly number[]) => a.reduce((s, x) => s + x, 0) / a.length;
  const wilder = (a: number[], n: number) => {
    if (a.length < n) return NaN;
    let v = mean(a.slice(0, n));
    for (let j = n; j < a.length; j++) v = (v * (n - 1) + a[j]!) / n;
    return v;
  };
  let entry: number | null = null;
  return bars.map((b, i) => {
    if (
      ![b.close, b.high, b.low].every((x) => Number.isFinite(x) && x > 0) ||
      b.low > b.high ||
      b.close < b.low ||
      b.close > b.high
    )
      throw new Error("Invalid OHLC");
    // Native code starts at candle count == slow*2 (zero-based index slow*2-1).
    if (i + 1 < slow * 2) return "warmup";
    const c = closes.slice(0, i + 1),
      tail = c.slice(-fast),
      avg = mean(tail),
      deviation = Math.sqrt(mean(tail.map((x) => (x - avg) ** 2)));
    const tr: number[] = [],
      up: number[] = [],
      down: number[] = [],
      gains: number[] = [],
      losses: number[] = [],
      dx: number[] = [];
    for (let j = 1; j <= i; j++) {
      const a = bars[j]!,
        prev = bars[j - 1]!;
      tr.push(Math.max(a.high - a.low, Math.abs(a.high - prev.close), Math.abs(a.low - prev.close)));
      const u = a.high - prev.high,
        v = prev.low - a.low;
      up.push(u > v && u > 0 ? u : 0);
      down.push(v > u && v > 0 ? v : 0);
      gains.push(Math.max(0, a.close - prev.close));
      losses.push(Math.max(0, prev.close - a.close));
      if (j >= fast) {
        const p = wilder(up, fast),
          m = wilder(down, fast);
        dx.push(p + m === 0 ? 0 : (100 * Math.abs(p - m)) / (p + m));
      }
    }
    const gain = wilder(gains, fast),
      loss = wilder(losses, fast),
      rsi = gain + loss === 0 ? 50 : (100 * gain) / (gain + loss),
      atr = wilder(tr, fast),
      adx = wilder(dx, fast);
    let enter = false,
      leave = false;
    if (d.signal === "ema_cross") {
      enter = ema(c, fast) > ema(c, slow);
      leave = ema(c, fast) < ema(c, slow);
    }
    if (d.signal === "rsi_mean_reversion") {
      enter = rsi < 30;
      leave = rsi > 50;
    }
    if (d.signal === "bollinger_bands") {
      enter = b.close < avg - 2 * deviation;
      leave = b.close >= avg;
    }
    if (d.signal === "donchian_breakout") {
      enter = b.close > Math.max(...bars.slice(i - fast, i).map((x) => x.high));
      leave = b.close < Math.min(...bars.slice(i - slow, i).map((x) => x.low));
    }
    if (d.signal === "macd_momentum") {
      const line = c.map((_, j) => ema(c.slice(0, j + 1), fast) - ema(c.slice(0, j + 1), slow));
      enter = line[i]! > ema(line, 9);
      leave = line[i]! < ema(line, 9);
    }
    if (d.filters.includes("adx_trend")) enter = enter && Number.isFinite(adx) && adx >= d.adx_threshold;
    if (d.filters.includes("volume")) {
      const vols = bars.slice(i - fast, i).map((x) => x.volume);
      if ([...vols, b.volume].some((x) => typeof x !== "number" || !Number.isFinite(x) || x < 0))
        throw new Error("Volume filter requires volume (finite and nonnegative)");
      enter = enter && b.volume! >= mean(vols as number[]) * d.volume_multiplier;
    }
    if (entry !== null && d.atr_stop && b.close < entry - d.atr_multiple * atr) leave = true;
    if (leave) {
      entry = null;
      return "exit";
    }
    if (enter) {
      entry ??= b.close;
      return "enter";
    }
    return "hold";
  });
}

/** Compile reviewed declarations only. Numeric literals originate in strict bounded schemas. */
export function declarationCSharp(name: string, raw: unknown) {
  if (!/^TA_Gen_[0-9a-f]{16}$/.test(name)) throw new Error("Invalid generated class name");
  const d = declarationSchema.parse(raw);
  const signal = {
    ema_cross: "enter=Ema(c,n,f)>Ema(c,n,s); leave=Ema(c,n,f)<Ema(c,n,s);",
    rsi_mean_reversion:
      "decimal g=Smooth(c,n,f,1), l=Smooth(c,n,f,2); decimal r=g+l==0?50:100*g/(g+l);enter=r<30;leave=r>50;",
    bollinger_bands:
      "decimal a=Mean(c,n,f),v=0;for(int j=n-f;j<n;j++)v+=(c[j].Close-a)*(c[j].Close-a);decimal sd=(decimal)Math.Sqrt((double)(v/f));enter=c[n-1].Close<a-2*sd;leave=c[n-1].Close>=a;",
    donchian_breakout:
      "decimal hi=c[n-2].High,lo=c[n-2].Low;for(int j=n-1-f;j<n-1;j++)hi=Math.Max(hi,c[j].High);for(int j=n-1-s;j<n-1;j++)lo=Math.Min(lo,c[j].Low);enter=c[n-1].Close>hi;leave=c[n-1].Close<lo;",
    macd_momentum:
      "decimal line=0,signal=0;for(int j=1;j<=n;j++){line=Ema(c,j,f)-Ema(c,j,s);signal=j==1?line:signal+0.2m*(line-signal);}enter=line>signal;leave=line<signal;",
  }[d.signal];
  return `// Reviewed declaration v2. Historical only. Market orders at next engine execution event.
using System;using System.Collections.Generic;using OsEngine.Entity;using OsEngine.OsTrader.Panels;using OsEngine.OsTrader.Panels.Attributes;using OsEngine.OsTrader.Panels.Tab;
namespace OsEngine.Robots{[Bot("${name}")]public class ${name}:BotPanel{
readonly BotTabSimple tab;readonly bool historical;readonly StrategyParameterString regime;readonly StrategyParameterInt fast,slow;
public ${name}(string name,StartProgram mode):base(name,mode){historical=mode==StartProgram.IsTester||mode==StartProgram.IsOsOptimizer;TabCreate(BotTabType.Simple);tab=TabsSimple[0];regime=CreateParameter("Regime","Off",new[]{"Off","OnlyLong","OnlyClosePosition"});fast=CreateParameter("fast period",10,2,100,1);slow=CreateParameter("slow period",30,3,200,1);CreateParameter("Volume type","Contracts",new[]{"Contracts"});CreateParameter("Volume",1m,1m,1m,1m);CreateParameter("Order type","Market",new[]{"Market"});CreateParameter("Slippage %",0m,0m,0m,1m);tab.CandleFinishedEvent+=OnCandle;}
public override string GetNameStrategyType(){return "${name}";}public override void ShowIndividualSettingsDialog(){}
void OnCandle(List<Candle> c){if(!historical||regime.ValueString=="Off"||c==null)return;int n=c.Count,f=fast.ValueInt,s=slow.ValueInt;if(f>=s||n<s*2)return;bool enter=false,leave=false;${signal}
${d.filters.includes("adx_trend") ? `enter=enter&&Adx(c,n,f)>=${d.adx_threshold}m;` : ""}
${d.filters.includes("volume") ? `decimal volume=0;for(int j=n-1-f;j<n-1;j++)volume+=c[j].Volume;enter=enter&&c[n-1].Volume>=volume/f*${d.volume_multiplier}m;` : ""}
var positions=tab.PositionsOpenAll;if(positions!=null&&positions.Count>0){foreach(var p in positions){bool stop=${d.atr_stop ? `c[n-1].Close<p.EntryPrice-${d.atr_multiple}m*Smooth(c,n,f,0)` : "false"};if((leave||stop)&&p.State==PositionStateType.Open&&p.OpenVolume>0)tab.CloseAtMarket(p,p.OpenVolume);}return;}if(enter&&regime.ValueString=="OnlyLong")tab.BuyAtMarket(1m);}
static decimal Ema(List<Candle> c,int n,int p){decimal v=c[0].Close;for(int j=1;j<n;j++)v+=2m/(p+1)*(c[j].Close-v);return v;}
static decimal Mean(List<Candle> c,int n,int p){decimal v=0;for(int j=n-p;j<n;j++)v+=c[j].Close;return v/p;}
static decimal Delta(List<Candle> c,int j,int k){decimal u=c[j].High-c[j-1].High,d=c[j-1].Low-c[j].Low;if(k==1)return Math.Max(0,c[j].Close-c[j-1].Close);if(k==2)return Math.Max(0,c[j-1].Close-c[j].Close);if(k==3)return u>d&&u>0?u:0;if(k==4)return d>u&&d>0?d:0;return Math.Max(c[j].High-c[j].Low,Math.Max(Math.Abs(c[j].High-c[j-1].Close),Math.Abs(c[j].Low-c[j-1].Close)));}
static decimal Smooth(List<Candle> c,int n,int p,int k){decimal v=0;for(int j=1;j<=p;j++)v+=Delta(c,j,k);v/=p;for(int j=p+1;j<n;j++)v=(v*(p-1)+Delta(c,j,k))/p;return v;}
static decimal Adx(List<Candle> c,int n,int p){decimal a=0;int count=0;for(int j=p+1;j<=n;j++){decimal u=Smooth(c,j,p,3),d=Smooth(c,j,p,4),v=u+d==0?0:100*Math.Abs(u-d)/(u+d);count++;if(count<=p)a+=v;else a=(a*(p-1)+v)/p;if(count==p)a/=p;}return count<p?0:a;}
}}`;
}
