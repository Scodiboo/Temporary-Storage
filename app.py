import os, re, uuid, sqlite3, time, platform
from pathlib import Path
from flask import Flask, request, jsonify, render_template, send_from_directory, abort
from werkzeug.utils import secure_filename

BASE = Path(__file__).resolve().parent
STORAGE = BASE / "storage"
DB = BASE / "data" / "share.db"
STORAGE.mkdir(exist_ok=True)
DB.parent.mkdir(exist_ok=True)

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 512 * 1024 * 1024

def database():
    con = sqlite3.connect(DB)
    con.row_factory = sqlite3.Row
    return con

def init_db():
    with database() as con:
        con.execute("""
        CREATE TABLE IF NOT EXISTS uploads(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            path TEXT UNIQUE NOT NULL,
            shared_by TEXT NOT NULL,
            device TEXT NOT NULL,
            size INTEGER NOT NULL,
            created REAL NOT NULL
        )
        """)
init_db()

def is_host():
    return request.remote_addr in ("127.0.0.1", "::1")

def safe_path(value=""):
    value = str(value).replace("\\", "/").strip("/")
    parts = value.split("/") if value else []
    if any(p in ("", ".", "..") for p in parts):
        abort(400)
    target = STORAGE.joinpath(*parts).resolve()
    if target != STORAGE.resolve() and STORAGE.resolve() not in target.parents:
        abort(403)
    return target

def clean_name(value):
    value = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", str(value).strip())
    value = value.strip(" .")
    if not value or value in (".", ".."):
        abort(400, "Invalid name")
    return value[:120]

def unique_path(folder, name):
    target = folder / name
    if not target.exists():
        return target
    stem, suffix = target.stem, target.suffix
    while True:
        candidate = folder / f"{stem}_{uuid.uuid4().hex[:6]}{suffix}"
        if not candidate.exists():
            return candidate

def identify_device(ua):
    ua = ua.lower()
    brands = [
        ("tecno", "TECNO"),
        ("infinix", "Infinix"),
        ("samsung", "Samsung Galaxy"),
        ("xiaomi", "Xiaomi"),
        ("redmi", "Redmi"),
        ("poco", "POCO"),
        ("oppo", "OPPO"),
        ("vivo", "vivo"),
        ("realme", "realme"),
        ("huawei", "Huawei"),
        ("oneplus", "OnePlus"),
        ("pixel", "Google Pixel"),
        ("iphone", "Apple iPhone"),
        ("ipad", "Apple iPad"),
    ]
    for key, label in brands:
        if key in ua:
            return label
    if "android" in ua:
        return "Android device"
    if "windows" in ua:
        return "Windows device"
    if "macintosh" in ua:
        return "Mac device"
    if "iphone" in ua or "ipad" in ua:
        return "Apple device"
    return "Unknown device"


@app.get("/manifest.json")
def manifest():
    return app.send_static_file("manifest.json")

@app.get("/")
def home():
    return render_template("index.html")

@app.get("/api/me")
def me():
    return jsonify(host=is_host(), device=identify_device(request.headers.get("User-Agent", "")))

@app.get("/api/files")
def list_files():
    rel = request.args.get("path", "")
    folder = safe_path(rel)
    if not folder.is_dir():
        abort(404)

    items = []
    for p in sorted(folder.iterdir(), key=lambda x: (not x.is_dir(), x.name.lower())):
        try:
            stat = p.stat()
            relative = p.relative_to(STORAGE).as_posix()
            with database() as con:
                meta = con.execute(
                    "SELECT shared_by,device,created FROM uploads WHERE path=?",
                    (relative,)
                ).fetchone()
            items.append({
                "name": p.name,
                "path": relative,
                "type": "folder" if p.is_dir() else "file",
                "size": stat.st_size if p.is_file() else 0,
                "modified": int(stat.st_mtime),
                "shared_by": meta["shared_by"] if meta else "Host",
                "device": meta["device"] if meta else "Host device",
                "uploaded": meta["created"] if meta else stat.st_mtime
            })
        except OSError:
            continue

    return jsonify(items=items, path=rel, host=is_host())


@app.post("/api/folder")
def create_folder():
    data = request.get_json(silent=True) or {}
    parent = safe_path(data.get("path", ""))

    if not parent.is_dir():
        abort(404)

    name = clean_name(data.get("name", ""))
    stem = name
    counter = 1

    while True:
        candidate = parent / (stem if counter == 1 else f"{stem} ({counter})")
        try:
            candidate.mkdir()
            break
        except FileExistsError:
            counter += 1
            if counter > 10000:
                abort(409, "Too many folders with this name")

    return jsonify(ok=True, name=candidate.name)


@app.post("/api/text")
def create_text():
    data = request.get_json(silent=True) or {}
    parent = safe_path(data.get("path", ""))

    if not parent.is_dir():
        abort(404)

    name = clean_name(data.get("name", ""))
    if not name.lower().endswith(".txt"):
        name += ".txt"

    stem = Path(name).stem
    suffix = Path(name).suffix
    content = str(data.get("content", ""))[:200000]

    for counter in range(1, 10001):
        filename = name if counter == 1 else f"{stem} ({counter}){suffix}"
        target = parent / filename
        try:
            with target.open("x", encoding="utf-8") as f:
                f.write(content)
            return jsonify(ok=True, name=filename)
        except FileExistsError:
            continue

    abort(409, "Could not create a unique filename")

@app.post("/api/upload")
def upload():
    started = time.perf_counter()
    print("[UPLOAD] Request received", flush=True)

    parent = safe_path(request.form.get("path", ""))
    if not parent.is_dir():
        abort(404)

    username = clean_name(request.form.get("username", "Guest"))[:40]
    device = clean_name(request.form.get("device", "Unknown device"))[:80]

    files = request.files.getlist("files")
    print(f"[UPLOAD] Form parsed in {time.perf_counter()-started:.3f}s; files={len(files)}", flush=True)

    if not files:
        abort(400, "Choose files first")

    saved = []
    for f in files:
        if not f.filename:
            continue

        name = secure_filename(f.filename) or ("file_" + uuid.uuid4().hex[:8])
        target = unique_path(parent, name)

        save_started = time.perf_counter()
        f.save(target)
        print(f"[UPLOAD] Saved {name} ({target.stat().st_size} bytes) in {time.perf_counter()-save_started:.3f}s", flush=True)

        relative = target.relative_to(STORAGE).as_posix()
        db_started = time.perf_counter()

        con = database()
        try:
            con.execute(
                "INSERT INTO uploads(path,shared_by,device,size,created) VALUES(?,?,?,?,?)",
                (relative, username, device, target.stat().st_size, time.time())
            )
            con.commit()
        finally:
            con.close()

        print(f"[UPLOAD] Database write took {time.perf_counter()-db_started:.3f}s", flush=True)
        saved.append(target.name)

    print(f"[UPLOAD] COMPLETE in {time.perf_counter()-started:.3f}s", flush=True)
    return jsonify(ok=True, files=saved)

@app.get("/download/<path:relative>")
def download(relative):
    target = safe_path(relative)
    if not target.is_file():
        abort(404)
    return send_from_directory(target.parent, target.name, as_attachment=True)

@app.post("/api/delete")
def delete_file():
    if not is_host():
        abort(403)
    data = request.get_json(silent=True) or {}
    target = safe_path(data.get("path", ""))
    if target == STORAGE or not target.exists():
        abort(404)

    import shutil
    relative = target.relative_to(STORAGE).as_posix()
    if target.is_dir():
        shutil.rmtree(target)
        with database() as con:
            con.execute("DELETE FROM uploads WHERE path=? OR path LIKE ?", (relative, relative + "/%"))
    else:
        target.unlink()
        with database() as con:
            con.execute("DELETE FROM uploads WHERE path=?", (relative,))
    return jsonify(ok=True)

@app.get("/api/recent")
def recent():
    with database() as con:
        rows = con.execute(
            "SELECT * FROM uploads ORDER BY created DESC LIMIT 30"
        ).fetchall()
    return jsonify([dict(r) for r in rows if safe_path(r["path"]).is_file()])

@app.get("/health")
def health():
    return jsonify(status="online", app="Hotspot Share")

if __name__ == "__main__":
    print("Hotspot Share: http://127.0.0.1:9000")
    app.run(host="0.0.0.0", port=9000, threaded=True)
