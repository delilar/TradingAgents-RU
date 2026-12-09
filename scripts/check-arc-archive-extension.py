"""Verify that an ARC SQLite archive still contains all rows of a frozen checkpoint."""
import argparse
import hashlib
import json
import sqlite3
from pathlib import Path


def readonly_uri(path):
    return path.resolve(strict=True).as_uri() + "?mode=ro"


def quoted(name):
    return '"' + name.replace('"', '""') + '"'


def verify(checkpoint, current, expected_hash):
    digest = hashlib.sha256(checkpoint.read_bytes()).hexdigest()
    if digest != expected_hash.lower():
        raise ValueError("Checkpoint SHA-256 mismatch")
    db = sqlite3.connect(readonly_uri(current), uri=True)
    try:
        db.execute("ATTACH DATABASE ? AS checkpoint", (readonly_uri(checkpoint),))
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        tables = {}
        for (table,) in db.execute(
            "SELECT name FROM checkpoint.sqlite_schema WHERE type='table' "
            "AND name NOT LIKE 'sqlite_%' ORDER BY name"
        ):
            name = quoted(table)
            original = f"SELECT * FROM checkpoint.{name}"
            actual = f"SELECT * FROM main.{name}"
            if db.execute(f"{original} EXCEPT {actual} LIMIT 1").fetchone():
                raise ValueError(f"Original rows missing or modified in {table}")
            tables[table] = db.execute(f"SELECT count(*) FROM checkpoint.{name}").fetchone()[0]
        for table, key in (("artifact", "run_id"), ("experiment_dataset", "experiment_id")):
            extra = (f"SELECT * FROM main.{table} WHERE {key} IN "
                     f"(SELECT id FROM checkpoint.experiment) EXCEPT SELECT * FROM checkpoint.{table}")
            if db.execute(f"{extra} LIMIT 1").fetchone():
                raise ValueError(f"Additional {table} records attached to original experiments")
        new_runs = db.execute(
            "SELECT id, kind, status FROM main.experiment WHERE id NOT IN "
            "(SELECT id FROM checkpoint.experiment) ORDER BY id"
        ).fetchall()
        return {"checkpoint_sha256": digest, "original_rows_verified": tables,
                "additional_experiments": [dict(zip(("id", "kind", "status"), row)) for row in new_runs]}
    finally:
        db.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkpoint", type=Path)
    parser.add_argument("current", type=Path)
    parser.add_argument("checkpoint_sha256")
    args = parser.parse_args()
    print(json.dumps(verify(args.checkpoint, args.current, args.checkpoint_sha256), indent=2))
