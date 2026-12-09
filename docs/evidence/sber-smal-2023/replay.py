from pathlib import Path
import collections, csv, hashlib, json, math, argparse
from decimal import Decimal as D
parser=argparse.ArgumentParser()
parser.add_argument('--source',type=Path,required=True,help='Local directory of captured ISS response bodies and original probe manifests')
parser.add_argument('--gcd',type=Path,required=True,help='TQBR crosscheck target-daily-alignment.csv')
parser.add_argument('--output',type=Path,required=True,help='Destination for derived CSV/summary')
args=parser.parse_args(); p=args.source; output=args.output;output.mkdir(parents=True,exist_ok=True)
with args.gcd.open(encoding='utf-8-sig',newline='') as f:
 gcd_by_date={r['date']:int(r['gcd_all_moex_intraday_volumes']) for r in csv.DictReader(f)}

source_manifest=json.loads((Path(__file__).resolve().parent/'sources-manifest.json').read_text(encoding='utf8'))
for entry in source_manifest['rawMarketBodies']:
 buf=(p/entry['localBody']).read_bytes()
 assert len(buf)==entry['length'] and hashlib.sha256(buf).hexdigest()==entry['sha256'],entry['localBody']
assert hashlib.sha256(args.gcd.read_bytes()).hexdigest()==source_manifest['TQBRGcdCrosscheck']['sha256']
manifest=[{'response':e['localBody'],'sha256':e['sha256'],'rows':e['rows']} for e in source_manifest['rawMarketBodies'] if e['localBody'].startswith('smal-min1-2023-')]
def load_history(base):
 out={}
 for start in (0,100,200):
  file=p/f'{base}-page{start}.body'; data=json.loads(file.read_bytes(),parse_float=D); h=data['history']; cursor=data['history.cursor']['data']
  assert cursor==[[start,250,100]],cursor
  for d in h['data']:
   row=dict(zip(h['columns'],d)); assert row['SECID']=='SBER'; date=row['TRADEDATE']; assert date not in out; out[date]=row
 assert len(out)==250
 return out
smal=load_history('smal-history-2023'); tqbr=load_history('history-2023'); assert smal.keys()==tqbr.keys()==gcd_by_date.keys()
bins=collections.defaultdict(list); times=set()
for entry in manifest:
 file=p/entry['response']; buf=file.read_bytes(); assert hashlib.sha256(buf).hexdigest()==entry['sha256']; data=json.loads(buf,parse_float=D)['candles']; assert len(data['data'])==entry['rows']
 for x in data['data']:
  row=dict(zip(data['columns'],x)); begin=row['begin']; assert begin not in times;times.add(begin); assert begin[:10] in smal,begin; assert row['volume']==int(row['volume']) and row['volume']>0
  bins[begin[:10]].append(row)
assert len(times)==4440
rows=[]
for date in sorted(smal):
 s=smal[date]; t=tqbr[date]; assert s['BOARDID']=='SMAL' and t['BOARDID']=='TQBR'; v=int(s['VOLUME']); n=int(s['NUMTRADES']); assert v==s['VOLUME'] and n==s['NUMTRADES'] and 0<n<=v
 b=bins[date]; vol=sum(int(x['volume']) for x in b); vals=sum(x['value'] for x in b); assert vol>0; assert all(x['low']*x['volume']-D('.01') <= x['value'] <= x['high']*x['volume']+D('.01') for x in b), date
 def nrequired(L):return sum((int(x['volume'])+L-2)//(L-1) for x in b)
 def required_ohlc_prints(x):
  # Four extrema/endpoints at distinct prices require distinct prints. If a non-flat
  # candle opens and closes at the same price that endpoint must execute twice.
  return len(set(x[k] for k in ('open','close','high','low'))) + int(x['open']==x['close'] and x['high']!=x['low'])
 def nrequired_ohlc(L):return sum(max((int(x['volume'])+L-2)//(L-1),required_ohlc_prints(x)) for x in b)
 assert nrequired(10)<=n and nrequired_ohlc(10)<=n,(date,nrequired(10),nrequired_ohlc(10),n)
 L_lower=next(L for L in range(2,11) if nrequired(L)<=n)
 L_ohlc_lower=next(L for L in range(2,11) if nrequired_ohlc(L)<=n)
 g=gcd_by_date[date];assert g==10 and int(t['VOLUME'])%g==0
 combined=[L for L in range(2,g+1) if g%L==0 and nrequired_ohlc(L)<=n]
 assert 10 in combined
 rows.append(dict(date=date,SMAL_NUMTRADES=n,SMAL_VOLUME_SHARES=v,SMAL_average_shares=v/n,minute_count=len(b),minute_volume_shares=vol,minute_matches_daily=vol==v,minute_value_rub_minus_daily=str(vals-s['VALUE']),min_trades_if_L2=nrequired(2),min_trades_if_L5=nrequired(5),min_trades_if_L10=nrequired(10),conditional_lot_lower_bound=L_lower,TQBR_daily_volume_shares=int(t['VOLUME']),min_trades_if_L2_with_ohlc=nrequired_ohlc(2),min_trades_if_L5_with_ohlc=nrequired_ohlc(5),min_trades_if_L10_with_ohlc=nrequired_ohlc(10),conditional_lower_bound_with_ohlc=L_ohlc_lower,TQBR_intraday_volume_gcd=g,conditional_combined_candidates='|'.join(map(str,combined))))
with (output/'smal-daily-lot-bounds.csv').open('w',encoding='utf8',newline='') as f:
 w=csv.DictWriter(f,fieldnames=rows[0].keys());w.writeheader();w.writerows(rows)
summary=dict(scope='SBER SMAL and TQBR dates 2023-01-09..2023-12-29',conditional_rule='Each SMAL trade contains 1..mainLot-1 shares; all candles scopes consistent; no exceptional decisions. Not a direct lot observation.',days=len(rows),volume_equal_days=sum(r['minute_matches_daily'] for r in rows),volume_mismatch_dates=[r['date'] for r in rows if not r['minute_matches_daily']],bars=len(times),positive_smal_trade_days=sum(r['SMAL_NUMTRADES']>0 for r in rows),daily_bound_distribution=dict(collections.Counter(math.ceil(r['SMAL_VOLUME_SHARES']/r['SMAL_NUMTRADES'])+1 for r in rows)),minute_distribution=dict(collections.Counter(r['conditional_lot_lower_bound'] for r in rows)),minute_excludes_L2=sum(r['min_trades_if_L2']>r['SMAL_NUMTRADES'] for r in rows),minute_excludes_L5=sum(r['min_trades_if_L5']>r['SMAL_NUMTRADES'] for r in rows),minute_excludes_L5_dates=[r['date'] for r in rows if r['min_trades_if_L5']>r['SMAL_NUMTRADES']],minute_does_not_exclude_L5_dates=[r['date'] for r in rows if r['min_trades_if_L5']<=r['SMAL_NUMTRADES']],minute_ohlc_excludes_L5=sum(r['min_trades_if_L5_with_ohlc']>r['SMAL_NUMTRADES'] for r in rows),minute_ohlc_excludes_L2=sum(r['min_trades_if_L2_with_ohlc']>r['SMAL_NUMTRADES'] for r in rows),minute_ohlc_lower_bound_distribution=dict(collections.Counter(r['conditional_lower_bound_with_ohlc'] for r in rows)),conditional_combined_candidate_counts=dict(collections.Counter(r['conditional_combined_candidates'] for r in rows)),conditional_combined_single_10_dates=[r['date'] for r in rows if r['conditional_combined_candidates']=='10'],conditional_combined_non_unique_dates=[r['date'] for r in rows if r['conditional_combined_candidates']!='10'],TQBR_intraday_gcd_input_sha256=hashlib.sha256(args.gcd.read_bytes()).hexdigest(),TQBR_daily_volume_gcd_across_period=math.gcd(*(r['TQBR_daily_volume_shares'] for r in rows)),min_daily_minutes=min(r['minute_count'] for r in rows),max_daily_minutes=max(r['minute_count'] for r in rows),daily_csv_sha256=hashlib.sha256((output/'smal-daily-lot-bounds.csv').read_bytes()).hexdigest())
(output/'smal-daily-lot-bounds-summary.json').write_text(json.dumps(summary,indent=2),encoding='utf8');print({k:v for k,v in summary.items() if not k.endswith('_dates')})
