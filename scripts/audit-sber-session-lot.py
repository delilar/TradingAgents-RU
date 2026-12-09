#!/usr/bin/env python3
"""Offline SBER/TQBR historical round-lot evidence replay (Python 3.10+).

Inputs:
  --target: exact OsData SBER.txt daily fixture (250 dates).
  --archive-dir: directory containing tinvest-2023.zip, iss-{0,100,200}.json,
    and consecutive iss-10m-{offset}.json from start=0 through a terminal
    page with fewer than 500 rows. See manifest.json for retrieval URLs.

Outputs (in the archive directory): manifest.json, aligned-bars.csv,
daily-alignment.csv, target-daily-alignment.csv, target-witness.csv.
Input bytes and the complete source-page list must match the repository's pinned
manifest (docs/evidence/sber-tqbr-session-lots-2023/manifest.json); mismatch
aborts before any output is overwritten. An explicit --pinned-manifest may
be used when the script is copied out of this checkout.
No network calls and no third-party packages are needed. Use normal Python,
not python -O / PYTHONOPTIMIZE: integrity assertions are mandatory.

Example:
  python scripts/audit-sber-session-lot.py --target /data/SBER.txt --archive-dir /data/source-archive

The method is independent of the expected lot: retain only full positive
minute aggregates with matching OHLC, an exact integral share/lot ratio,
and a unique integer estimate from exchange turnover and price bounds.
All disagreements are recorded, rather than rounded or silently suppressed.
"""
from collections import defaultdict, Counter
from datetime import datetime, timedelta, timezone
from decimal import Decimal as D
from pathlib import Path
import argparse
import csv
import functools
import hashlib
import json
import math
import sys
import zipfile

if not __debug__:
    sys.exit(
        "Refusing to run with optimized Python: integrity assertions must remain enabled."
    )
ap = argparse.ArgumentParser(
    description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
)
ap.add_argument("--target", required=True, type=Path)
ap.add_argument("--archive-dir", required=True, type=Path)
ap.add_argument(
    "--pinned-manifest",
    type=Path,
    default=Path(__file__).resolve().parents[1]
    / "docs"
    / "evidence"
    / "sber-tqbr-session-lots-2023"
    / "manifest.json",
)
args = ap.parse_args()
p = args.archive_dir
target = args.target


def sha(f):
    return hashlib.sha256(f.read_bytes()).hexdigest()


def save_csv(path, rows):
    with path.open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]))
        w.writeheader()
        w.writerows(rows)


def load(f):
    return json.loads(f.read_text(encoding="utf-8"), parse_float=D)


def source_entry(path):
    if not path.is_file():
        raise SystemExit(f"Missing pinned input: {path}")
    return {"name": path.name, "sha256": sha(path), "bytes": path.stat().st_size}


def observed_source_paths(directory):
    # Check the complete set of downloaded pages, not just files in the manifest.
    daily = sorted(
        (
            path
            for path in directory.glob("iss-*.json")
            if path.stem.removeprefix("iss-").isdigit()
        ),
        key=lambda x: int(x.stem.split("-")[-1]),
    )
    candles = sorted(
        directory.glob("iss-10m-*.json"), key=lambda x: int(x.stem.split("-")[-1])
    )
    return [directory / "tinvest-2023.zip", *daily, *candles]


def verify_inputs(directory, target_path, pinned):
    paths = observed_source_paths(directory)
    expected = pinned["sources"]
    if [path.name for path in paths] != [entry["name"] for entry in expected]:
        raise SystemExit(
            "Pinned raw source file list mismatch; replay requires the exact original pages."
        )
    for path, entry in zip(paths, expected):
        if source_entry(path) != entry:
            raise SystemExit(f"Pinned SHA-256/size mismatch: {path}")
    if source_entry(target_path) != pinned["target"]:
        raise SystemExit(f"Pinned target SHA-256/name/size mismatch: {target_path}")


pinned_bytes = args.pinned_manifest.read_bytes()
pinned_manifest = json.loads(pinned_bytes)
verify_inputs(p, target, pinned_manifest)


def pos_ohlc(o, c, h, l):
    return 0 < l <= min(o, c) <= max(o, c) <= h


os = {}
for r in csv.reader(target.open(encoding="utf-8-sig")):
    date = datetime.strptime(r[0], "%Y%m%d").date().isoformat()
    assert date not in os
    os[date] = int(r[6])
assert len(os) == 250
daily_mo = {}
mo_daily_files = []
for offset in (0, 100, 200):
    f = p / f"iss-{offset}.json"
    mo_daily_files.append(f)
    j = load(f)
    cursor = j["history.cursor"]["data"][0]
    assert cursor == [offset, 254, 100]
    for a in j["history"]["data"]:
        r = dict(zip(j["history"]["columns"], a))
        d = r["TRADEDATE"]
        assert d not in daily_mo and (r["BOARDID"], r["SECID"]) == ("TQBR", "SBER")
        assert int(r["VOLUME"]) == r["VOLUME"] > 0
        daily_mo[d] = int(r["VOLUME"])
assert len(daily_mo) == 254 and all(
    d in daily_mo and v == daily_mo[d] for d, v in os.items()
)
assert set(os) == {
    d for d in daily_mo if "2023-01-09" <= d <= "2023-12-29"
}, "target calendar mismatch"
f = p / "tinvest-2023.zip"
z = zipfile.ZipFile(f)
assert z.testzip() is None
assert len(z.namelist()) == len(set(z.namelist())), "duplicate archive members"
tb = defaultdict(list)
tdays = set()
allminutes = set()
for n in z.namelist():
    assert n.startswith("e6123145-9665-43e0-8413-cd61b8aa9b13_2023") and n.endswith(
        ".csv"
    )
    for r in csv.reader(z.read(n).decode().splitlines(), delimiter=";"):
        assert (
            len(r) == 8
            and r[0] == "e6123145-9665-43e0-8413-cd61b8aa9b13"
            and r[1] not in allminutes
        )
        assert pos_ohlc(*map(D, r[2:6])) and int(r[6]) >= 0
        allminutes.add(r[1])
        local = (
            datetime.fromisoformat(r[1].replace("Z", "+00:00"))
            .astimezone(timezone(timedelta(hours=3)))
            .replace(tzinfo=None)
        )
        assert local.second == 0 and local.microsecond == 0
        assert local.strftime("%Y%m%d") == n[-12:-4], "archive date/member mismatch"
        key = local.replace(minute=local.minute // 10 * 10).isoformat(sep=" ")
        tdays.add(key[:10])
        tb[key].append(r)
mo = {}
candle_files = sorted(
    p.glob("iss-10m-*.json"), key=lambda x: int(x.stem.split("-")[-1])
)
for i, path in enumerate(candle_files):
    assert int(path.stem.split("-")[-1]) == i * 500
    j = load(path)
    col = j["candles"]["columns"]
    assert col == ["open", "close", "high", "low", "value", "volume", "begin", "end"]
    data = j["candles"]["data"]
    if i < len(candle_files) - 1:
        assert len(data) == 500
    else:
        assert len(data) < 500, "missing terminal page"
    for r in data:
        dt = datetime.fromisoformat(r[6])
        end = datetime.fromisoformat(r[7])
        assert (
            r[6] not in mo
            and dt <= end <= dt + timedelta(minutes=9, seconds=59)
            and dt.minute % 10 == dt.second == 0
        )
        if "10:10:00" <= r[6][11:] <= "18:20:00":
            assert end == dt + timedelta(minutes=9, seconds=59)
        assert int(r[5]) == r[5] and pos_ohlc(*r[:4]) and r[4] > 0 and r[5] > 0
        mo[r[6]] = r
mo_dates = {r[:10] for r in mo}
assert mo_dates == daily_mo.keys(), (set(daily_mo) - mo_dates, mo_dates - set(daily_mo))
result = []
for key, r in sorted(mo.items()):
    if not ("10:10:00" <= key[11:] <= "18:20:00"):
        continue
    rows = sorted(tb[key], key=lambda x: x[1])
    vol = sum(int(x[6]) for x in rows)
    start = (
        datetime.fromisoformat(key)
        .replace(tzinfo=timezone(timedelta(hours=3)))
        .astimezone(timezone.utc)
    )
    expected = [
        (start + timedelta(minutes=i)).strftime("%Y-%m-%dT%H:%M:%SZ") for i in range(10)
    ]
    full = [x[1] for x in rows] == expected and all(int(x[6]) > 0 for x in rows)
    oh = (
        (
            D(rows[0][2]),
            D(rows[-1][3]),
            max(D(x[4]) for x in rows),
            min(D(x[5]) for x in rows),
        )
        if rows
        else None
    )
    matches = oh == tuple(r[:4])
    bounds = (
        (D(r[4]) / (vol * D(r[2])), D(r[4]) / (vol * D(r[3])))
        if vol > 0
        else (None, None)
    )
    # Candidate bound includes all possible weighted-average execution prices within [low,high].
    candidates = (
        (math.ceil(bounds[0]), math.floor(bounds[1])) if vol > 0 else (None, None)
    )
    exact_integer = int(r[5]) // vol if vol and int(r[5]) % vol == 0 else None
    unique10 = candidates == (10, 10)
    compatible = (
        exact_integer is not None
        and exact_integer > 0
        and candidates == (exact_integer, exact_integer)
    )
    qualified = compatible and matches and full
    result.append(
        {
            "begin_msk": key,
            "end_msk": r[7],
            "moex_open": r[0],
            "moex_close": r[1],
            "moex_high": r[2],
            "moex_low": r[3],
            "moex_volume_shares": r[5],
            "moex_value_rub": r[4],
            "t_volume_lots": vol,
            "t_open": oh[0] if oh else "",
            "t_close": oh[1] if oh else "",
            "t_high": oh[2] if oh else "",
            "t_low": oh[3] if oh else "",
            "t_minute_count": len(rows),
            "all_expected_minutes_positive": full,
            "exact_10": r[5] == 10 * vol,
            "ohlc_match": matches,
            "ratio_lower": bounds[0],
            "ratio_upper": bounds[1],
            "candidate_low": candidates[0],
            "candidate_high": candidates[1],
            "candidate_unique10": unique10,
            "exact_integer_ratio": exact_integer,
            "compatible_unique_integer": compatible,
            "qualified": qualified,
        }
    )
day = defaultdict(list)
all_mo_vols = defaultdict(list)
for k, r in mo.items():
    all_mo_vols[k[:10]].append(int(r[5]))
for r in result:
    day[r["begin_msk"][:10]].append(r)
daily = []
for d in sorted(day):
    rr = day[d]
    exact = [r for r in rr if r["qualified"]]
    alternatives = [
        r
        for r in rr
        if r["all_expected_minutes_positive"]
        and r["ohlc_match"]
        and r["candidate_low"] == r["candidate_high"]
        and not r["candidate_unique10"]
    ]
    missing = [r for r in rr if not r["all_expected_minutes_positive"]]
    ambiguous = [
        r
        for r in rr
        if r["all_expected_minutes_positive"]
        and r["ohlc_match"]
        and not r["candidate_unique10"]
        and r["candidate_low"] != r["candidate_high"]
    ]
    daily.append(
        {
            "date": d,
            "osdata": d in os,
            "moex_daily_shares": daily_mo[d],
            "osdata_daily_shares": os.get(d, ""),
            "gcd_all_moex_intraday_volumes": functools.reduce(math.gcd, all_mo_vols[d]),
            "bars": len(rr),
            "moex_missing_expected_regular_bars": 50 - len(rr),
            "ohlc_full_eligible": sum(
                r["ohlc_match"] and r["all_expected_minutes_positive"] for r in rr
            ),
            "exact_integer_ratio_eligible": sum(
                r["ohlc_match"]
                and r["all_expected_minutes_positive"]
                and r["exact_integer_ratio"] is not None
                for r in rr
            ),
            "ohlc_full_volume_disagreements": sum(
                r["ohlc_match"]
                and r["all_expected_minutes_positive"]
                and not r["exact_10"]
                for r in rr
            ),
            "candidate_bound_empty_eligible": sum(
                r["ohlc_match"]
                and r["all_expected_minutes_positive"]
                and r["candidate_low"] > r["candidate_high"]
                for r in rr
            ),
            "candidate_bound_multiple_eligible": sum(
                r["ohlc_match"]
                and r["all_expected_minutes_positive"]
                and r["candidate_low"] < r["candidate_high"]
                for r in rr
            ),
            "exact10": sum(r["exact_10"] for r in rr),
            "ohlc_exact": sum(r["ohlc_match"] for r in rr),
            "missing_or_nonpositive_minutes": len(missing),
            "disagreeing_volume": sum(not r["exact_10"] for r in rr),
            "ambiguous_or_empty_candidate_among_ohlc_full": len(ambiguous),
            "unique_other_candidate_among_ohlc_full": len(alternatives),
            "qualified_bars": len(exact),
            "qualified_integer_candidates": ";".join(
                map(str, sorted({r["exact_integer_ratio"] for r in exact}))
            ),
            "first_qualified": exact[0]["begin_msk"] if exact else "",
        }
    )
target_daily = [r for r in daily if r["osdata"]]
witness = []
for d in sorted(os):
    exact = [r for r in day[d] if r["qualified"]]
    if exact:
        witness.append(exact[0])
covered = {r["date"] for r in daily if r["qualified_bars"] > 0}
manifest = {
    "tbank_url": "https://invest-public-api.tinkoff.ru/history-data?figi=BBG004730N88&year=2023",
    "moex_daily_url_template": (
        "https://iss.moex.com/iss/history/engines/stock/markets/shares/"
        "boards/TQBR/securities/SBER.json?from=2023-01-01&till=2023-12-31&start={offset}"
    ),
    "source_schema_docs": {
        "moex_volume_value_units": "https://fs.moex.com/f/11743/netflow2-get-data-ru.html",
        "tbank_volume_utc_and_uuid": "https://developer.tbank.ru/invest/services/history-md/head-history-md",
        "moex_exact_sber_tqbr_endpoint": (
            "https://docshub.moex.com/docs/protocols/ISS/trading_progress/iss_general"
        ),
        "moex_regular_session_2022": "https://www.moex.com/n51095?nt=111",
        "moex_july2023_unchanged_schedule": "https://www.moex.com/s3511",
        "moex_msk_utc_plus3": "https://www.moex.com/ru/stock-market",
        "figi_sber_identity": "https://www.openfigi.com/id/BBG004730N88",
        "tinkoff_official_sdk_figi_sber": (
            "https://github.com/Tinkoff/invest-python/blob/main/"
            "examples/wiseplat_create_take_profit_stop_order.py"
        ),
    },
    "regular_window_msk": "10:10:00–18:29:59, inclusive complete ten-minute bins (50 per day)",
    "candidate_definition": (
        "For a full positive 10-minute broker aggregate, exact integer q = "
        "MOEX shares / T-bank lots; require OHLC identity and independently "
        "unique compatible integer turnover bounds "
        "[MOEX RUB/(broker lots * MOEX high), MOEX RUB/(broker lots * MOEX low)]. "
        "Select earliest qualified witness only after candidate is determined."
    ),
    "moex_10min_url_template": (
        "https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/"
        "securities/SBER/candles.json?from=2023-01-01&till=2023-12-31&interval=10&start={offset}"
    ),
    "sources": [
        {"name": f.name, "sha256": sha(f), "bytes": f.stat().st_size}
        for f in [p / "tinvest-2023.zip", *mo_daily_files, *candle_files]
    ],
    "target": {
        "name": target.name,
        "sha256": sha(target),
        "bytes": target.stat().st_size,
    },
    "moex_rows": len(mo),
    "archive_1m_rows": len(allminutes),
    "moex_days": len(day),
    "extra_archive_days": sorted(tdays - mo_dates),
    "excluded_moex_days": sorted(mo_dates - os.keys()),
    "missing_target_dates": sorted(os.keys() - covered),
    "qualified_target_days": len(covered & os.keys()),
    "min_qualified_bars_per_target_date": min(
        r["qualified_bars"] for r in target_daily
    ),
    "max_qualified_bars_per_target_date": max(
        r["qualified_bars"] for r in target_daily
    ),
    "target_gcd_histogram": dict(
        Counter(r["gcd_all_moex_intraday_volumes"] for r in target_daily)
    ),
    "observed_exact_integers_ohlc_full": dict(
        Counter(
            r["exact_integer_ratio"]
            for r in result
            if r["begin_msk"][:10] in os
            and r["ohlc_match"]
            and r["all_expected_minutes_positive"]
            and r["exact_integer_ratio"] is not None
        )
    ),
    "qualified_compatible_integers": dict(
        Counter(
            r["exact_integer_ratio"]
            for r in result
            if r["begin_msk"][:10] in os and r["qualified"]
        )
    ),
    "target_summary": {
        k: sum(r[k] for r in target_daily)
        for k in (
            "bars",
            "moex_missing_expected_regular_bars",
            "ohlc_full_eligible",
            "exact_integer_ratio_eligible",
            "ohlc_full_volume_disagreements",
            "candidate_bound_empty_eligible",
            "candidate_bound_multiple_eligible",
            "exact10",
            "ohlc_exact",
            "missing_or_nonpositive_minutes",
            "disagreeing_volume",
            "ambiguous_or_empty_candidate_among_ohlc_full",
            "unique_other_candidate_among_ohlc_full",
            "qualified_bars",
        )
    },
}
assert (
    len(target_daily) == len(witness) == 250
), "incomplete evidence: insufficient per-date qualified bars"
assert (
    len(manifest["qualified_compatible_integers"]) == 1
), "conflicting compatible integer candidates"
inferred = int(next(iter(manifest["qualified_compatible_integers"])))
assert set(manifest["observed_exact_integers_ohlc_full"]) == {
    inferred
}, "conflicting exact integer volume ratios among eligible bars"
assert all(r["gcd_all_moex_intraday_volumes"] % inferred == 0 for r in target_daily)
if json.loads(json.dumps(manifest)) != pinned_manifest:
    raise SystemExit(
        "Recomputed manifest differs from pinned evidence; refusing to overwrite outputs."
    )
# Recheck immediately before writing any output in case the inputs changed during replay.
verify_inputs(p, target, pinned_manifest)
save_csv(p / "aligned-bars.csv", result)
save_csv(p / "daily-alignment.csv", daily)
save_csv(p / "target-daily-alignment.csv", target_daily)
save_csv(p / "target-witness.csv", witness)
(p / "manifest.json").write_bytes(pinned_bytes)
print(
    json.dumps(
        {
            k: v
            for k, v in manifest.items()
            if k not in ("sources", "extra_archive_days")
        },
        indent=2,
    )
)
print("one inferred candidate:", inferred)
