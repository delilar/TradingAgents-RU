#!/usr/bin/env python3
"""Audit dated public evidence; prints are observations, never simulated fills.
No source file is modified. Missing events and unavailable bar-publication times stay null.
"""
import argparse, bisect, collections, csv, datetime as dt, gzip, hashlib, importlib.util, json, pathlib, re, zipfile
from decimal import Decimal
ROOT=pathlib.Path(__file__).resolve().parents[3]
SRC=ROOT/'work/arc/exchange-clock-2023/sources'
CROSS=ROOT/'work/arc/sber-lot-followup/crosscheck'
OUT=ROOT/'outputs/TradingAgents-RU/docs/evidence/sber-clock-sources'
U=dt.timezone.utc; MSK=dt.timezone(dt.timedelta(hours=3)); COINS='e6123145-9665-43e0-8413-cd61b8aa9b13'
spec=importlib.util.spec_from_file_location('load_dates',pathlib.Path(__file__).with_name('research-sber-clock-download.py')); dl=importlib.util.module_from_spec(spec);spec.loader.exec_module(dl)

def h(p): return hashlib.sha256(p.read_bytes()).hexdigest()
def utc(s): return dt.datetime.fromisoformat(s.replace('Z','+00:00'))
def norm(s): return s.astimezone(U).isoformat(timespec='microseconds').replace('+00:00','Z')
def bound(day,time): return dt.datetime.fromisoformat(day+'T'+time).replace(tzinfo=MSK).astimezone(U)
def aggregate(rows):
    if not rows:return None
    return {'open':str(rows[0][1]),'close':str(rows[-1][1]),'high':str(max(x[1] for x in rows)),'low':str(min(x[1] for x in rows)),'volume_lots':sum(x[2] for x in rows),'observed_rows':len(rows)}
def timestamp_set(rows,i):
    if i < 0 or i >= len(rows):return None
    t=rows[i][0]; l=bisect.bisect_left(rows,t,key=lambda x:x[0]); r=bisect.bisect_right(rows,t,key=lambda x:x[0]); rr=rows[l:r]
    return {'utc':norm(t),'msk':t.astimezone(MSK).isoformat(timespec='microseconds'),'prices_rub_per_share':sorted({str(x[1]) for x in rr},key=Decimal),'reported_lots_total':sum(x[2] for x in rr),'same_timestamp_rows':len(rr),'trade_directions':sorted({x[3] for x in rr})}
def first_at(rows,target): return timestamp_set(rows,bisect.bisect_left(rows,target,key=lambda x:x[0]))
def last_before(rows,target): return timestamp_set(rows,bisect.bisect_left(rows,target,key=lambda x:x[0])-1)
def window(rows,start,end):
    l=bisect.bisect_left(rows,start,key=lambda x:x[0]);r=bisect.bisect_left(rows,end,key=lambda x:x[0]); rr=rows[l:r]
    return {'count':len(rr),'lots':sum(x[2] for x in rr),'first_print':timestamp_set(rows,l) if l<r else None,'last_print':timestamp_set(rows,r-1) if l<r else None,'min_price':str(min(x[1] for x in rr)) if rr else None,'max_price':str(max(x[1] for x in rr)) if rr else None}
def inspect_trade(d,path,mo):
    rows=[]; source=collections.Counter(); directions=collections.Counter(); same_rows=0; inversions=0; previous=None; seen=set()
    with gzip.open(path,'rt',encoding='utf-8-sig',newline='') as f:
        dr=csv.DictReader(f); assert dr.fieldnames==['TRADE_TS','TICKER_CC','DIRECTION','PRICE','QUANTITY','TRADE_SOURCE','INSTRUMENT_UID']
        for raw in dr:
            if raw['TICKER_CC']!='SBER_TQBR' or raw['INSTRUMENT_UID']!=COINS: raise ValueError('instrument mismatch')
            source[raw['TRADE_SOURCE']]+=1; directions[raw['DIRECTION']]+=1
            if raw['TRADE_SOURCE']!='EXCHANGE':continue
            ts=utc(raw['TRADE_TS']); price=Decimal(raw['PRICE']); vol=int(raw['QUANTITY']); direction=raw['DIRECTION']; key=tuple(raw.values())
            assert ts.utcoffset()==dt.timedelta(0) and ts.astimezone(MSK).date().isoformat()==d and price>0 and vol>0 and direction in ('BUY','SELL')
            if key in seen: same_rows+=1
            seen.add(key)
            if previous and ts<previous: inversions+=1
            previous=ts; rows.append((ts,price,vol,direction))
    rows.sort(key=lambda x:x[0]); assert rows
    day_start=bound(d,'09:50:00'); reg_open=bound(d,'10:00:00'); main_end=bound(d,'18:50:00'); even_open=bound(d,'19:00:00'); even_reg=bound(d,'19:05:00'); day_end=bound(d,'23:50:00'); t50=day_end+dt.timedelta(seconds=50)
    ag=aggregate(rows); mopen,mclose,mhigh,mlow=(Decimal(str(mo[k])) for k in ('OPEN','CLOSE','HIGH','LOW'))
    observed_close=timestamp_set(rows,len(rows)-1); actual_last=rows[-1][0]; target_last=actual_last+dt.timedelta(seconds=50)
    return {'source_path':str(path.relative_to(ROOT)).replace('\\','/'),'sha256':h(path),'bytes':path.stat().st_size,'source_counts':dict(source),'trade_directions':dict(directions),'identical_extra_rows_retained':same_rows,'timestamp_inversions_before_sort':inversions,'trade_ids_present':False,'open_close_timestamp_tie_unambiguous_price':len(timestamp_set(rows,0)['prices_rub_per_share'])==1 and len(observed_close['prices_rub_per_share'])==1,'aggregate_reported_order':ag,'moex_numtrades':mo['NUMTRADES'],'moex_volume_shares':mo['VOLUME'],'archive_minus_moex_rows':len(rows)-mo['NUMTRADES'],'archive_minus_moex_shares_at_10':ag['volume_lots']*10-mo['VOLUME'],'open_matches_moex':mopen in {Decimal(x) for x in timestamp_set(rows,0)['prices_rub_per_share']},'close_matches_moex':mclose in {Decimal(x) for x in observed_close['prices_rub_per_share']},'high_matches_moex':mhigh==Decimal(ag['high']),'low_matches_moex':mlow==Decimal(ag['low']),'census_proven':False,'earliest_print':timestamp_set(rows,0),'last_print':observed_close,'seconds_last_print_before_scheduled_close':(day_end-actual_last).total_seconds(),'observed_last_print_plus_50_utc':norm(target_last),'observed_last_plus50_session_closed_by_schedule':target_last>=day_end,'first_at_or_after_observed_last_plus50_same_day':first_at(rows,target_last),'observed_main_auction_window':window(rows,bound(d,'18:40:00'),main_end),'observed_open_auction_window':window(rows,day_start,reg_open),'observed_after_main_end_before_even_open':window(rows,main_end,even_open),'observed_evening_open_auction_window':window(rows,even_open,even_reg),'observed_last50s_before_nominal_full_close':window(rows,day_end-dt.timedelta(seconds=50),day_end),'observed_first50s_after_nominal_full_close':window(rows,day_end,t50),'observed_first_at_or_after_full_close_plus50_same_day':first_at(rows,t50),'observed_first_regular_trade':first_at(rows,reg_open),'observed_first_at_or_after_regular_start_plus50':first_at(rows,reg_open+dt.timedelta(seconds=50)),'observed_regular_first50s':window(rows,reg_open,reg_open+dt.timedelta(seconds=50)),'observed_regular_first100s':window(rows,reg_open,reg_open+dt.timedelta(seconds=100)),'observed_regular_open_at_10_00_basis':'2022-09-12 announced standard schedule; phase/halts not certified per date','book_side_executable_prices':None,'publication_time':None}

def main():
    ap=argparse.ArgumentParser();ap.add_argument('--work-only',action='store_true');ap.add_argument('--reuse-work-cache',action='store_true',help='Reuse prior local trade extraction only when source SHA-256 matches; omit for full independent reparse');args=ap.parse_args(); OUT.mkdir(parents=True,exist_ok=True)
    out=SRC if args.work_only else OUT
    daily,create,fill,nextdays,ranking=dl.load_dates(); mo={}
    assert h(dl.DATA)=='56edebc26ac15c3691ea19d94c7aa9aae5cb592ef060cee6adea2a71d1f818fc'
    pins={'iss-0.json':'b45be3b6449b143afee6307354d753170e80f47c1acdd691736426cf1b93aedd','iss-100.json':'904498d35a9c17c9954e875b1c24e192fe004b7f549980d380a82a9a95f06bc3','iss-200.json':'ad270f833501323b68d1667fbb36c3807e8e0d0f5cdf9ba2f1bebf0a702a2afa'}
    for p in sorted(CROSS.glob('iss-*.json')):
        if re.fullmatch(r'iss-\d+.json',p.name):
            assert h(p)==pins[p.name]; js=json.loads(p.read_text()); x=js['history']; mo.update({r[1]:dict(zip(x['columns'],r)) for r in x['data']})
    zpath=CROSS/'tinvest-2023.zip'; assert h(zpath)=='3059706deab1772399212274e889ac0519c13b43b59fe1624df7cb12bc03a367'; minute=collections.defaultdict(list)
    with zipfile.ZipFile(zpath) as z:
        for f in z.namelist():
            for r in csv.reader(z.read(f).decode('utf-8-sig').splitlines(),delimiter=';'):
                assert r[0]==COINS
                ts=utc(r[1]); d=ts.astimezone(MSK).date().isoformat(); minute[d].append((ts,Decimal(r[2]),Decimal(r[3]),Decimal(r[4]),Decimal(r[5]),int(r[6])))
    assert len(mo)==254 and set(mo)<=set(minute) and len(daily)==250
    listed_days={'2023-01-03','2023-01-04','2023-01-05','2023-01-06','2023-02-24','2023-05-08','2023-11-06'}
    closed={'2023-01-02','2023-02-23','2023-03-08','2023-05-01','2023-05-09','2023-06-12'}
    expected={str(dt.date(2023,1,1)+dt.timedelta(days=i)) for i in range(365) if (dt.date(2023,1,1)+dt.timedelta(days=i)).weekday()<5}-closed
    assert len(expected)==254 and set(mo)==expected
    attempts={}
    if (SRC/'download-attempts.jsonl').exists():
        for l in (SRC/'download-attempts.jsonl').read_text().splitlines():
            try: a=json.loads(l);attempts[a['date']]=a
            except json.JSONDecodeError:pass # may be concurrent append; incomplete line is never credited
    outrows=[]; events={}; ds=sorted(daily)
    cached={} 
    if args.reuse_work_cache and (SRC/'trade-print-observations.json').exists(): cached=json.loads((SRC/'trade-print-observations.json').read_text())['by_date']
    for d in sorted(mo):
        m=mo[d]; mi=sorted(minute[d]); assert m['BOARDID']=='TQBR' and m['SECID']=='SBER' and m['TRADINGSESSION']==3
        row={'date':d,'osdata_original_development_day':d in daily,'official_expected_market_day':True,'holiday_trading_notice':d in listed_days,'next_development_session':ds[ds.index(d)+1] if d in ds[:-1] else None,'native_open_orders':sum(x['leg']=='open' for x in create[d]),'native_all_orders':len(create[d]),'native_reported_fills':len(fill[d]),'is_next_session_of_entry':d in nextdays,'settlement_cycle':'T+2' if d<'2023-07-31' else 'T+1','timezone':'Europe/Moscow UTC+03:00','day_scope':'FULL_SESSION_INCLUDES_EVENING','scheduled_main_close_utc':norm(bound(d,'18:50:00')),'scheduled_full_session_end_utc':norm(bound(d,'23:50:00')),'candidate_plus50_full_end_utc':norm(bound(d,'23:50:50')),'candidate_plus50_full_end_msk':bound(d,'23:50:50').astimezone(MSK).isoformat(),'candidate_plus50_scheduled_matching_open':False,'exact_phase_history_certified':False,'bar_first_available_utc':None,'bar_final_available_utc':None,'broker_delivery_utc':None,'clock_readiness':'NOT_PROVEN','minute_archive_first_bar_utc':norm(mi[0][0]),'minute_archive_last_bar_utc':norm(mi[-1][0]),'minute_archive_positive_bars':sum(x[-1]>0 for x in mi),'minute_archive_close_rub':str(mi[-1][2]),'moex_daily_close_rub':str(m['CLOSE']),'moex_legal_close_rub':str(m['LEGALCLOSEPRICE']),'moex_daily_close_matches_last_minute':mi[-1][2]==Decimal(str(m['CLOSE'])),'moex_legal_close_differs':Decimal(str(m['LEGALCLOSEPRICE']))!=Decimal(str(m['CLOSE'])),'osdata_daily_close_matches_moex':Decimal(daily[d]['close'])==Decimal(str(m['CLOSE'])) if d in daily else None,'osdata_daily_full_ohlcv_matches_moex':all(Decimal(str(daily[d][n]))==Decimal(str(m[k])) for n,k in [('open','OPEN'),('high','HIGH'),('low','LOW'),('close','CLOSE'),('volume_shares','VOLUME')]) if d in daily else None,'moex_tradingsession':m['TRADINGSESSION'],'archive_requested':d in ranking}
        path=SRC/f'tbank-trades-{d}.csv.gz'
        if d=='2023-01-09' and not path.exists():path=SRC/'tbank-trades-20230109.raw'
        if path.exists():
            try:
                actual_hash=h(path); pinned=(attempts.get(d) or {}).get('sha256');
                if d=='2023-01-09': pinned='09c536146d07e3be841fc15fe617577e012526494f5d4d005b7ec942c64de5b0'
                assert pinned==actual_hash, 'unverified acquisition hash'
                e=cached[d] if d in cached and cached[d].get('sha256')==actual_hash and cached[d].get('moex_numtrades')==m['NUMTRADES'] and cached[d].get('moex_volume_shares')==m['VOLUME'] else inspect_trade(d,path,m); acquisition=attempts.get(d) if d!='2023-01-09' else {'date':d,'url':dl.URL.format(date=d),'retrieved_utc':'2026-12-09T11:20:00Z','http_status':'200','status':'ACQUIRED','sha256':actual_hash}; e['acquisition']={k:acquisition.get(k) for k in ('date','url','retrieved_utc','http_status','status','sha256')}; events[d]=e;row.update(trade_archive_status='EVENTS_PRESENT_DIAGNOSTIC_ONLY',archive_rows=e['aggregate_reported_order']['observed_rows'],rows_diff_moex=e['archive_minus_moex_rows'],shares_diff_moex=e['archive_minus_moex_shares_at_10'],last_observed_print_utc=e['last_print']['utc'],observed_last_plus50_utc=e['observed_last_print_plus_50_utc'],observed_last_plus50_session_closed=e['observed_last_plus50_session_closed_by_schedule'],prints_after_nominal_end_50s=e['observed_first50s_after_nominal_full_close']['count'],archive_sha256=e['sha256'],archive_close_matches_moex=e['close_matches_moex'])
            except (ValueError,AssertionError,OSError) as ex: row.update(trade_archive_status='INVALID_OR_INCOMPLETE_ARCHIVE',archive_error=type(ex).__name__)
        else:row.update(trade_archive_status='NOT_ACQUIRED' if d in attempts else 'NOT_YET_ACQUIRED' if d in ranking else 'OUTSIDE_ORDER_SWEEP')
        outrows.append(row)
    fields=list(dict.fromkeys(k for r in outrows for k in r));
    with (out/'per-date-clock-evidence.csv').open('w',newline='',encoding='utf-8') as f:
        w=csv.DictWriter(f,fieldnames=fields);w.writeheader();w.writerows(outrows)
    (out/'trade-print-observations.json').write_text(json.dumps({'classification':'ARCHIVED_TRADE_PRINT_DIAGNOSTICS_NOT_FILLS','by_date':events},indent=2),encoding='utf-8')
    coverage={'source_days':len(daily),'broker_minute_non_moex_dates':sorted(set(minute)-set(mo)),'broker_minute_non_moex_date_count':len(set(minute)-set(mo)),'moex_calendar_days_full_year':len(expected),'daily_moex_254_days':len(mo),'native_dataset_excluded_days':sorted(set(mo)-set(daily)),'date_set_match_development_range':set(daily)=={d for d in expected if '2023-01-09'<=d<='2023-12-29'},'daily_close_matches_last_minute_count_all':sum(r['moex_daily_close_matches_last_minute'] for r in outrows),'native_daily_close_matches_moex_count':sum(r['osdata_daily_close_matches_moex'] is True for r in outrows),'native_daily_full_ohlcv_matches_moex_count':sum(r['osdata_daily_full_ohlcv_matches_moex'] is True for r in outrows),'legal_close_differs_count_development':sum(r['moex_legal_close_differs'] and r['osdata_original_development_day'] for r in outrows),'minute_archive_first_time_counts':dict(collections.Counter(r['minute_archive_first_bar_utc'][11:16] for r in outrows)),'minute_archive_last_time_counts':dict(collections.Counter(r['minute_archive_last_bar_utc'][11:16] for r in outrows)),'clock_proven_dates':0,'creation_dates_requested':len([d for d,x in create.items() if x]),'creation_dates_acquired':sum(bool(create[d]) for d in events),'entry_dates_requested':len([d for d,x in create.items() if any(o['leg']=='open' for o in x)]),'entry_dates_acquired':sum(any(o['leg']=='open' for o in create[d]) for d in events),'legacy_fill_days_requested':len([d for d,x in fill.items() if x]),'legacy_fill_days_acquired':sum(bool(fill[d]) for d in events),'next_entry_dates_requested':len(nextdays),'next_entry_dates_acquired':sum(d in nextdays for d in events),'any_order_or_next_dates_requested':len(ranking),'any_order_or_next_dates_acquired':sum(d in ranking for d in events),'missing_creation_dates':sorted(d for d,x in create.items() if x and d not in events),'missing_entry_dates':sorted(d for d,x in create.items() if any(o['leg']=='open' for o in x) and d not in events),'missing_legacy_fill_dates':sorted(d for d,x in fill.items() if x and d not in events),'missing_next_entry_dates':sorted(nextdays-set(events)),'archive_planned_unavailable_dates':sorted(set(ranking)-set(events)),'trade_archive_dates_total':len(events),'trade_archive_complete_census_dates':0,'aggregate_archive_matches_moex_event_rows':sum(e['archive_minus_moex_rows']==0 for e in events.values()),'aggregate_archive_matches_moex_share_volume':sum(e['archive_minus_moex_shares_at_10']==0 for e in events.values()),'archive_last_close_matches_moex':sum(e['close_matches_moex'] for e in events.values()),'archived_last_print_plus50_after_scheduled_close':sum(e['observed_last_plus50_session_closed_by_schedule'] for e in events.values()),'archive_event_rows_total':sum(e['aggregate_reported_order']['observed_rows'] for e in events.values()),'archive_raw_non_exchange_rows_total':sum(sum(v for k,v in e['source_counts'].items() if k!='EXCHANGE') for e in events.values()),'archive_raw_identical_extra_rows_retained':sum(e['identical_extra_rows_retained'] for e in events.values()),'archive_observed_last_print_seconds_before_close_min':min([e['seconds_last_print_before_scheduled_close'] for e in events.values()],default=None),'archive_observed_last_print_seconds_before_close_max':max([e['seconds_last_print_before_scheduled_close'] for e in events.values()],default=None),'archive_nominal_plus50_prints':sum(e['observed_first50s_after_nominal_full_close']['count'] for e in events.values()),'inputs':{'native_daily':{'path':str(dl.DATA.relative_to(ROOT)).replace('\\','/'),'sha256':h(dl.DATA)},'broker_minute_zip':{'path':str(zpath.relative_to(ROOT)).replace('\\','/'),'sha256':h(zpath)},'moex_daily_json':{str(p.relative_to(ROOT)).replace('\\','/'):h(p) for p in CROSS.glob('iss-*.json') if re.fullmatch(r'iss-\d+.json',p.name)}},'artifacts':{f:h(out/f) for f in ('per-date-clock-evidence.csv','trade-print-observations.json')},'actual_bar_availability_verified':False,'actual_market_phase_and_matching_book_verified':False,'permits_admission':False}
    coverage['archive_attempts_count']=sum(1 for l in (SRC/'download-attempts.jsonl').read_text().splitlines() if l.strip()) if (SRC/'download-attempts.jsonl').exists() else 0
    coverage['archive_unavailable_last_attempts']={d:{k:attempts[d].get(k) for k in ('url','retrieved_utc','http_status','status','curl_exit')} for d in sorted(set(ranking)-set(events)) if d in attempts}
    (out/'coverage.json').write_text(json.dumps(coverage,indent=2),encoding='utf-8');print(json.dumps(coverage,indent=2))
if __name__=='__main__':main()







