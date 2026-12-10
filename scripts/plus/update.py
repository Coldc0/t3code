#!/usr/bin/env python3
"""Build and install the local enhanced macOS application from signed upstream releases."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

UPSTREAM = "https://github.com/pingdotgg/t3code.git"
RELEASE_API = "https://api.github.com/repos/pingdotgg/t3code/releases/latest"
PLUS_ID = "local.t3tools.t3code.agy3m"
STOCK_REQUIREMENT = '=anchor apple generic and identifier "com.t3tools.t3code" and certificate leaf[subject.OU] = "ARK85ZXQ4Z"'
APP_NAME = "T3 Code Plus.app"
CHUNK_BYTES = 4 * 1024 * 1024
SOURCE_REF = "refs/heads/t3-code-plus"


def run(*args, cwd=None, **options):
    return subprocess.run(args, cwd=cwd, check=True, **options)


def output(*args, cwd=None, env=None):
    return subprocess.check_output(args, cwd=cwd, env=env, text=True).strip()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def replace_bundles(app, repo):
    contents = app / "Contents"
    info_path = contents / "Info.plist"
    info = plistlib.loads(info_path.read_bytes())
    archive = contents / "Resources/app.asar"
    integrity = info["ElectronAsarIntegrity"]["Resources/app.asar"]
    replacements = {
        ("apps", "server", "dist"): repo / "apps/server/dist",
        ("apps", "desktop", "dist-electron"): repo / "apps/desktop/dist-electron",
    }
    sources = {}
    with archive.open("rb") as previous:
        _, header_size, _, length = struct.unpack("<4I", previous.read(16))
        header = previous.read(length)
        if sha(header) != integrity["hash"]:
            raise ValueError("Stock ASAR integrity mismatch")
        root = json.loads(header)

        def build_tree(source, existing, location):
            files = {}
            for path in sorted(source.iterdir()):
                name = path.name
                child = location + (name,)
                prior = existing.get(name, {})
                if path.is_dir():
                    files[name] = build_tree(path, prior.get("files", {}), child)
                elif path.suffix != ".map" and not name.startswith("."):
                    data = path.read_bytes()
                    entry = {"size": len(data), "integrity": {
                        "algorithm": "SHA256", "hash": sha(data), "blockSize": CHUNK_BYTES,
                        "blocks": [sha(data[i:i + CHUNK_BYTES]) for i in range(0, len(data), CHUNK_BYTES)],
                    }}
                    if prior.get("unpacked"):
                        entry["unpacked"] = True
                        target = contents.joinpath("Resources", "app.asar.unpacked", *child)
                        if not target.exists() or target.read_bytes() != data:
                            target.parent.mkdir(parents=True, exist_ok=True)
                            shutil.copy2(path, target)
                    else:
                        sources[child] = path
                        if path.stat().st_mode & 0o111:
                            entry["executable"] = True
                    files[name] = entry
            return {"files": files}

        for location, source in replacements.items():
            node = root
            for name in location:
                node = node["files"][name]
            node["files"] = build_tree(source, node["files"], location)["files"]

        packed = []
        offset = 0

        def assign(node, location=()):
            nonlocal offset
            for name, entry in node["files"].items():
                child = location + (name,)
                if "files" in entry:
                    assign(entry, child)
                elif "size" in entry and not entry.get("unpacked"):
                    original_offset = int(entry["offset"]) if "offset" in entry else None
                    entry["offset"] = str(offset)
                    offset += entry["size"]
                    packed.append((sources.get(child), original_offset, entry["size"]))

        assign(root)
        header = json.dumps(root, ensure_ascii=False, separators=(",", ":")).encode()
        padded = (len(header) + 3) // 4 * 4
        temp = archive.with_suffix(".new")
        with temp.open("wb") as target:
            target.write(struct.pack("<4I", 4, padded + 8, padded + 4, len(header)))
            target.write(header + b"\0" * (padded - len(header)))
            for new_file, original_offset, size in packed:
                if new_file:
                    with new_file.open("rb") as source:
                        shutil.copyfileobj(source, target)
                else:
                    previous.seek(8 + header_size + original_offset)
                    remaining = size
                    while remaining:
                        chunk = previous.read(min(CHUNK_BYTES, remaining))
                        if not chunk:
                            raise ValueError("Unexpected EOF in stock ASAR")
                        target.write(chunk)
                        remaining -= len(chunk)
            if target.tell() != 16 + padded + offset:
                raise ValueError("Incorrect repacked ASAR length")
        temp.replace(archive)
    integrity["hash"] = sha(header)
    info.update(CFBundleIdentifier=PLUS_ID, CFBundleDisplayName="T3 Code Plus")
    # Electron 按内部名称寻找 Helper。只改显示名，保留上游的可执行文件和 Helper 名称。
    info_path.write_bytes(plistlib.dumps(info))
    (contents / "Resources/app-update.yml").unlink(missing_ok=True)


def metadata(app):
    path = app / "Contents/Resources/plus-build.json"
    return json.loads(path.read_text()) if path.is_file() else {}


def smoke_backend(command, env, directory):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    log_file = directory / "smoke.log"
    with log_file.open("wb") as log:
        server = subprocess.Popen(
            [*command, "serve", "--host", "127.0.0.1", "--port", str(port),
             "--base-dir", str(directory / "test-home")],
            env=env, stdout=log, stderr=subprocess.STDOUT,
        )
        try:
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline and server.poll() is None:
                try:
                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=1) as response:
                        if response.status == 200:
                            return
                except OSError:
                    time.sleep(0.25)
            raise RuntimeError("Staged backend did not start on the isolated test port")
        finally:
            if server.poll() is None:
                server.terminate()
                try:
                    server.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    server.kill()
                    server.wait()


def stage(stock, repo, target, tag, source_commit, upstream_commit):
    run("codesign", "--verify", "--deep", "--strict", "-R", STOCK_REQUIREMENT, str(stock))
    for marker, path in (
        (b"t3-meter:read", repo / "apps/desktop/dist-electron/main.cjs"),
        (b"t3-snowfield", repo / "apps/desktop/dist-electron/preload.cjs"),
        (b"sweepRidge", repo / "apps/desktop/dist-electron/preload.cjs"),
    ):
        if marker not in path.read_bytes():
            raise ValueError(f"Plus enhancement missing from {path.name}: {marker}")
    server = repo / "apps/server/dist"
    server_chunks = [*server.glob("*.mjs")]
    if not any(b"antigravityInactivityRetryLimit" in p.read_bytes() for p in server_chunks):
        raise ValueError("Plus retry setting missing from backend")
    if not any(b"antigravity-cloudcode-h2-proxy" in p.read_bytes() for p in server_chunks):
        raise ValueError("Plus H2 keepalive proxy missing from backend")
    if not any(b"agentSessions.importSelected" in p.read_bytes() for p in server_chunks):
        raise ValueError("Plus incremental session sync missing from backend")
    if not any(b"skippedNativeSessionIds" in p.read_bytes() for p in server_chunks):
        raise ValueError("Plus incremental skip classification missing from backend")
    if not any("Antigravity 自动续跑上限".encode() in p.read_bytes()
               for p in (server / "client/assets").glob("*.js")):
        raise ValueError("Plus retry setting missing from the settings UI")
    # 在临时包中完成签名和试运行，任何失败都不会碰到用户正在用的应用。
    with tempfile.TemporaryDirectory(prefix="staging-", dir=target.parent) as work:
        candidate = Path(work) / APP_NAME
        run("ditto", str(stock), str(candidate))
        replace_bundles(candidate, repo)
        contents = candidate / "Contents"
        marker = {"tag": tag, "source": source_commit, "upstream": upstream_commit}
        (contents / "Resources/plus-build.json").write_text(json.dumps(marker) + "\n")
        run("codesign", "--force", "--sign", "-", str(candidate))
        run("codesign", "--verify", "--deep", "--strict", str(candidate))
        executable = plistlib.loads((contents / "Info.plist").read_bytes())["CFBundleExecutable"]
        command = [str(contents / "MacOS" / executable),
                   str(contents / "Resources/app.asar/apps/server/dist/bin.mjs")]
        env = {**os.environ, "ELECTRON_RUN_AS_NODE": "1"}
        version = output(*command, "--version", env=env)
        if version != f"t3 {tag}":
            raise ValueError(f"Bundled server version mismatch: {version}")
        smoke_backend(command, env, Path(work))
        if target.exists():
            shutil.rmtree(target)
        candidate.rename(target)
    print(f"Staged {tag} with Plus enhancements", flush=True)


def app_running(app):
    prefix = str(app) + "/Contents/"
    commands = output("/bin/ps", "-axo", "command=")
    return any(line.strip().startswith(prefix) for line in commands.splitlines())


def apply_update(app, pending, state):
    if not pending.exists() or app_running(app):
        return
    run("codesign", "--verify", "--deep", "--strict", str(pending))
    backup = state / "Previous T3 Code Plus.app"
    if backup.exists():
        shutil.rmtree(backup)
    if app.exists():
        app.rename(backup)
    try:
        pending.rename(app)
    except OSError:
        if backup.exists():
            backup.rename(app)
        raise
    print(f"Installed {metadata(app)['tag']} with Plus enhancements", flush=True)


def github_token():
    for key in ("GITHUB_TOKEN", "GH_TOKEN"):
        token = os.environ.get(key, "").strip()
        if token:
            return token
    for candidate in (shutil.which("gh"), "/opt/homebrew/bin/gh", "/usr/local/bin/gh"):
        if not candidate or not os.path.isfile(candidate):
            continue
        try:
            token = subprocess.check_output(
                [candidate, "auth", "token"],
                text=True,
                stderr=subprocess.DEVNULL,
                timeout=5,
            ).strip()
        except (OSError, subprocess.SubprocessError):
            continue
        if token:
            return token
    return None


def parse_scutil_proxy(raw):
    values = {}
    exceptions = []
    in_exceptions = False
    for line in raw.splitlines():
        trimmed = line.strip()
        if not trimmed or trimmed in ("<dictionary> {", "}"):
            if trimmed == "}":
                in_exceptions = False
            continue
        if in_exceptions:
            match = re.match(r"^\d+\s*:\s*(.+)$", trimmed)
            if match:
                exceptions.append(match.group(1).strip())
            continue
        if re.match(r"^ExceptionsList\s*:\s*<array>\s*\{$", trimmed):
            in_exceptions = True
            continue
        match = re.match(r"^([A-Za-z0-9_]+)\s*:\s*(.+)$", trimmed)
        if match:
            values[match.group(1)] = match.group(2).strip()

    proxy_url = None
    if values.get("HTTPSEnable") == "1" and values.get("HTTPSProxy"):
        port = values.get("HTTPSPort", "").strip()
        host = values["HTTPSProxy"].strip()
        proxy_url = f"http://{host}:{port}" if port else f"http://{host}"
    elif values.get("HTTPEnable") == "1" and values.get("HTTPProxy"):
        port = values.get("HTTPPort", "").strip()
        host = values["HTTPProxy"].strip()
        proxy_url = f"http://{host}:{port}" if port else f"http://{host}"
    elif values.get("SOCKSEnable") == "1" and values.get("SOCKSProxy"):
        port = values.get("SOCKSPort", "").strip()
        host = values["SOCKSProxy"].strip()
        proxy_url = f"socks5h://{host}:{port}" if port else f"socks5h://{host}"

    no_proxy = ",".join(exceptions) if exceptions else ""
    return proxy_url, no_proxy


def apply_macos_system_proxy():
    if sys.platform != "darwin":
        return
    if any(os.environ.get(k, "").strip() for k in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy")):
        return
    scutil = "/usr/sbin/scutil" if os.path.isfile("/usr/sbin/scutil") else "scutil"
    try:
        raw = subprocess.check_output([scutil, "--proxy"], text=True, stderr=subprocess.DEVNULL, timeout=3)
    except (OSError, subprocess.SubprocessError):
        return
    proxy_url, no_proxy = parse_scutil_proxy(raw)
    if not proxy_url:
        return
    for key in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"):
        os.environ[key] = proxy_url
    if no_proxy and not (os.environ.get("NO_PROXY") or os.environ.get("no_proxy")):
        os.environ["NO_PROXY"] = no_proxy
        os.environ["no_proxy"] = no_proxy


def latest_release():
    base_headers = {
        "User-Agent": "T3-Code-Plus-Updater",
        "Accept": "application/vnd.github+json",
    }
    token = github_token()
    headers = {**base_headers, "Authorization": f"Bearer {token}"} if token else base_headers
    request = urllib.request.Request(RELEASE_API, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=25) as response:
            release = json.load(response)
    except urllib.error.HTTPError as exc:
        if exc.code == 401 and token:
            anonymous = urllib.request.Request(RELEASE_API, headers=base_headers)
            with urllib.request.urlopen(anonymous, timeout=25) as response:
                release = json.load(response)
        else:
            raise
    tag = release["tag_name"]
    if not re.fullmatch(r"v\d+\.\d+\.\d+", tag) or release["prerelease"]:
        raise ValueError("Expected a stable upstream release")
    asset_name = f"T3-Code-{tag[1:]}-arm64.zip"
    url = next(asset["browser_download_url"] for asset in release["assets"] if asset["name"] == asset_name)
    if url != f"https://github.com/pingdotgg/t3code/releases/download/{tag}/{asset_name}":
        raise ValueError("Unexpected upstream release location")
    return tag, url


def update(repo, app, state):
    pending = state / "Pending T3 Code Plus.app"
    apply_update(app, pending, state)
    tag, url = latest_release()
    source = output("git", "rev-parse", SOURCE_REF, cwd=repo)
    if any(metadata(path).get("tag") == tag and metadata(path).get("source") == source
           for path in (app, pending)):
        return
    with tempfile.TemporaryDirectory(prefix="build-", dir=state) as work:
        scratch = Path(work)
        checkout = scratch / "source"
        run("git", "clone", "--shared", "--single-branch", "--branch", "t3-code-plus", str(repo), str(checkout))
        run("git", "checkout", "--detach", source, cwd=checkout)
        run("git", "fetch", "--no-tags", UPSTREAM,
            f"refs/tags/{tag}:refs/tags/{tag}", cwd=checkout)
        upstream = output("git", "rev-parse", f"{tag}^{{commit}}", cwd=checkout)
        # 合并只在隔离目录发生。冲突、构建或校验失败时，保留现有安装。
        run("git", "-c", "user.name=T3 Code Plus", "-c", "user.email=t3-plus@localhost",
            "merge", "--no-edit", upstream, cwd=checkout)
        run("pnpm", "install", "--frozen-lockfile", cwd=checkout)
        run("pnpm", "exec", "vp", "test", "run",
            "apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.test.ts",
            "apps/server/src/orchestration-v2/IdleCompaction.test.ts",
            "apps/server/src/serverSettings.test.ts", "packages/contracts/src/settings.test.ts",
            "packages/client-runtime/src/state/contextWindow.test.ts",
            "apps/server/src/provider/antigravityCloudCodeProxy.test.ts",
            "apps/server/src/provider/antigravityAuthSupport.test.ts",
            "apps/server/src/project/AgentSessionImporter.test.ts", cwd=checkout)
        build_env = {**os.environ, "APP_VERSION": tag[1:]}
        run("pnpm", "exec", "vp", "run", "--filter", "t3", "build", cwd=checkout, env=build_env)
        desktop = checkout / "apps/desktop"
        run("node", "scripts/build-preview-annotation-css.mjs", cwd=desktop)
        run("pnpm", "exec", "vp", "pack", cwd=desktop, env=build_env)
        archive = scratch / "upstream.zip"
        run("curl", "--fail", "--location", "--silent", "--show-error", "--retry", "2",
            "--max-time", "300", "--output", str(archive), url)
        extracted = scratch / "upstream"
        run("ditto", "-xk", str(archive), str(extracted))
        stage(next(extracted.glob("*.app")), checkout, pending, tag, source, upstream)
    apply_update(app, pending, state)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", required=True, type=Path)
    parser.add_argument("--app", default=Path.home() / "Applications" / APP_NAME, type=Path)
    parser.add_argument("--state", default=Path.home() / "Library/Application Support/T3 Code Plus/updater", type=Path)
    parser.add_argument("--stock", type=Path, help="Stage already built bundles using this signed stock app")
    parser.add_argument("--tag")
    parser.add_argument("--apply-only", action="store_true")
    args = parser.parse_args()
    apply_macos_system_proxy()
    args.state.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (args.state / "update.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        if args.stock:
            if not args.tag:
                parser.error("--stock requires --tag")
            source = output("git", "rev-parse", "HEAD", cwd=args.repo)
            upstream = output("git", "rev-parse", "origin/main", cwd=args.repo)
            stage(args.stock, args.repo, args.state / "Pending T3 Code Plus.app", args.tag, source, upstream)
        elif args.apply_only:
            apply_update(args.app, args.state / "Pending T3 Code Plus.app", args.state)
        else:
            update(args.repo, args.app, args.state)


if __name__ == "__main__":
    main()
