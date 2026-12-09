#!/usr/bin/env python3
"""Acquire documented public trade archives for previously observed 2023 SBER orders.
Never requests a live or holdout date; no authentication or paid endpoints.
"""
import argparse, collections, concurrent.futures, csv, datetime as dt, gzip, hashlib, json, pathlib, subprocess, time
ROOT = pathlib.Path(__file__).resolve().parents[3]
ARC = ROOT / 'work/arc'
BASE = ARC / 'sber-lot-conditional-v1-followup'
DATA = BASE / 'bin/Data/Set_TA_SBER_20230109_20231229/SBER/Day/SBER.txt'
OUT = ARC / 'exchange-clock-2023/sources'
CA = ROOT / 'work/ru-ca/moex-ca-bundle.pem'
URL = 'https://invest-public-api.tbank.ru/history-trades/{date}?instrumentId=SBER_TQBR'
UID='e6123145-9665-43e0-8413-cd61b8aa9b13'
def hashfile(p): return hashlib.sha256(p.read_bytes()).hexdigest()
def load_dates():
    daily={dt.datetime.strptime(r[0],'%Y%m%d').date().isoformat(): {'open': r[2], 'high': r[3], 'low':r[4], 'close':r[5], 'volume_shares':int(r[6])} for r in csv.reader(DATA.open())}
    assert len(daily)==250 and min(daily)=='2023-01-09' and max(daily)=='2023-12-29'
    create=collections.defaultdict(list); fill=collections.defaultdict(list)
    for base in (BASE, ARC/'conditional-v2-runs', ARC/'conditional-v21-runs'):
        for path in sorted(base.glob('runs/*/ostester-report.json')):
            x=json.loads(path.read_text(encoding='utf-8-sig'))['execution_export']; run=path.parent.name
            for order in x['orders']:
                create[order['time_create_native'][:10]].append(dict(run=run, order_ref=order['order_ref'], side=order['side'], leg=order['leg'], native_time=order['time_create_native'], conditional=order['is_stop_or_profit'], state=order['state']))
            for row in x['rows']:
                fill[row['time_native'][:10]].append(dict(run=run,order_ref=row['order_ref'],side=row['side'],leg=row['leg'],native_time=row['time_native']))
    ds=sorted(daily); assert set(create) <= set(ds) and set(fill) <= set(ds)
    next_days={ds[i+1] for i,d in enumerate(ds[:-1]) if d in create and any(o['leg']=='open' and not o['conditional'] for o in create[d])}
    # Prefer all creation days before any legacy-fill/next-session-only dates.
    ranking=sorted(create)+sorted((next_days|set(fill))-set(create))
    assert len(ranking)==len(set(ranking))
    return daily, create, fill, next_days, ranking

def download(date):
    raw=OUT/f'tbank-trades-{date}.csv.gz'
    sample=OUT/'tbank-trades-20230109.raw'
    if date=='2023-01-09' and sample.exists() and not raw.exists(): raw.write_bytes(sample.read_bytes())
    if raw.exists(): return {'date':date, 'status':'LOCAL', 'path':str(raw.relative_to(ROOT)), 'bytes':raw.stat().st_size,'sha256':hashfile(raw)}
    temp=raw.with_suffix('.partial')
    # No redirects, no auth. Avoid saving response headers/cookies.
    result=subprocess.run(['curl.exe','--silent','--show-error','--max-time','75','--cacert',str(CA),'--output',str(temp),'--write-out','%{http_code}',URL.format(date=date)],capture_output=True,text=True)
    record={'date':date,'url':URL.format(date=date),'retrieved_utc':dt.datetime.now(dt.timezone.utc).isoformat(),'curl_exit':result.returncode,'http_status':result.stdout}
    if result.returncode==0 and result.stdout=='200' and temp.exists():
        try:
            with gzip.open(temp,'rt',encoding='utf-8-sig') as f:
                assert next(csv.reader(f))==['TRADE_TS','TICKER_CC','DIRECTION','PRICE','QUANTITY','TRADE_SOURCE','INSTRUMENT_UID']
            temp.replace(raw); record.update(status='ACQUIRED',path=str(raw.relative_to(ROOT)),bytes=raw.stat().st_size,sha256=hashfile(raw))
        except (OSError,AssertionError,StopIteration): record.update(status='INVALID_FORMAT')
    else: record.update(status='NOT_ACQUIRED')
    if temp.exists():
        # Only remove file created by this request, never a source archive.
        temp.unlink()
    return record

def main():
    parser=argparse.ArgumentParser();parser.add_argument('--download',action='store_true');parser.add_argument('--only-creation',action='store_true');parser.add_argument('--all-development',action='store_true');args=parser.parse_args()
    OUT.mkdir(parents=True,exist_ok=True); daily,create,fill,next_days,ranking=load_dates()
    requested=sorted(create) if args.only_creation else ranking
    if args.all_development: requested=ranking+sorted(set(daily)-set(ranking))
    (OUT/'archive-date-plan.json').write_text(json.dumps({'create_days':len(create),'legacy_fill_days':len(fill),'next_session_days':len(next_days),'total_selected':len(requested),'date_order':requested,'source_days':list(daily),'creation_by_date':create,'native_fills_by_date':fill},indent=2),encoding='utf-8')
    if not args.download: return
    pending=[d for d in requested if not (OUT/f'tbank-trades-{d}.csv.gz').exists()]
    with (OUT/'download-attempts.jsonl').open('a',encoding='utf-8') as log:
        # 20 files per 65s, under published 30 files/min/IP, no repeat on failed requests in this invocation.
        for i in range(0,len(pending),20):
            t=time.monotonic(); batch=pending[i:i+20]
            with concurrent.futures.ThreadPoolExecutor(max_workers=8) as executor:
                for f in concurrent.futures.as_completed([executor.submit(download,d) for d in batch]):
                    row=f.result(); line=json.dumps(row); print(line,flush=True);log.write(line+'\n'); log.flush()
            if i+20<len(pending): time.sleep(max(0,65-(time.monotonic()-t)))
if __name__=='__main__':main()
