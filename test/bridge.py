
import sys, json, sqlite3
db = sqlite3.connect(sys.argv[1], isolation_level=None); db.row_factory = sqlite3.Row
db.execute("PRAGMA foreign_keys=ON")
req = json.load(sys.stdin); out = []
db.execute("BEGIN")
try:
    for q in req:
        cur = db.execute(q["sql"], q["params"])
        rows = [dict(r) for r in cur.fetchall()] if cur.description else []
        out.append({"rows": rows, "changes": cur.rowcount if not cur.description else len(rows)})
    db.execute("COMMIT")
except Exception as e:
    db.execute("ROLLBACK"); print(json.dumps({"error": str(e)})); sys.exit(0)
print(json.dumps({"results": out}))
