"""Inspect Repo Workspace's local session records using only the Python standard library."""
import argparse
import datetime
import json
import sqlite3
from pathlib import Path
from uuid import UUID

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--data-dir", type=Path, default=Path.home() / "Library/Application Support/org.repo-workspace.desktop")
parser.add_argument("--session", type=UUID, help="show this session's events; omit to list all sessions")
parser.add_argument("--chat", action="store_true", help="also include the saved conversation for this session")
args = parser.parse_args()
root = args.data_dir.expanduser().resolve()
registry = root / "workspace.sqlite"
if not registry.is_file():
    registry = root / "session-folders.sqlite"
db = sqlite3.connect(registry.as_uri() + "?mode=rw", uri=True) if registry.is_file() else None
logs = root / "session-events"
chat_table = "chats"
if db:
    # SQLite may need to create WAL sidecars after the last app host exits.
    # Open the existing file and restrict this connection to reads.
    db.execute("PRAGMA query_only=ON")
    db.execute("BEGIN")
    if db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='chat_records'").fetchone():
        chat_table = "chat_records"
if not args.session:
    sessions = {f.stem for f in logs.glob("*.jsonl")}
    if db:
        sessions.update(row[0] for row in db.execute(f"SELECT session FROM bindings UNION SELECT session FROM {chat_table} UNION SELECT session FROM transcripts"))
    for key in sorted(sessions):
        folder = db.execute("SELECT folder FROM bindings WHERE session=?", (key,)).fetchone() if db else None
        print(key, folder[0] if folder else "(no folder)", "traced" if (logs / (key + ".jsonl")).exists() else "no event trace", sep="\t")
else:
    key = str(args.session)
    path = logs / (key + ".jsonl")
    if path.exists():
        with path.open() as events:
            for line in events:
                e = json.loads(line)
                at = datetime.datetime.fromtimestamp(e["at_ms"]/1000, datetime.timezone.utc).isoformat(timespec="milliseconds")
                print(at, e.get("run") or "-", e["event"], json.dumps(e["detail"], ensure_ascii=False), sep="\t")
    else:
        print("No event trace recorded for this session.")
    if args.chat and db:
        row = db.execute(f"SELECT data FROM {chat_table} WHERE session=?", (key,)).fetchone()
        if row:
            if chat_table == "chat_records" and db.execute(
                "SELECT 1 FROM chat_item_layouts WHERE session=?", (key,)
            ).fetchone():
                items = (
                    json.loads(item[0])
                    for item in db.execute(
                        "SELECT data FROM chat_items WHERE session=? ORDER BY position", (key,)
                    )
                )
            else:
                items = json.loads(row[0]).get("items", [])
            for item in items:
                print(json.dumps(item, ensure_ascii=False))
