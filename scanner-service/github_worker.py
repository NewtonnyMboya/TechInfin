import hashlib
import json
import os
import subprocess
import tempfile
from pathlib import Path

import requests
from server import inspect_content

SUPABASE_URL = os.environ["SUPABASE_URL"].rstrip("/")
WORKER_SECRET = os.environ["SCAN_WORKER_SECRET"]
ENDPOINT = SUPABASE_URL + "/functions/v1/scan-worker"
HEADERS = {"Authorization": "Bearer " + WORKER_SECRET, "Content-Type": "application/json"}
MAX_BYTES = 500 * 1024 * 1024

def post(payload):
    response = requests.post(ENDPOINT, headers=HEADERS, json=payload, timeout=60)
    response.raise_for_status()
    return response.json()

def main():
    claimed = post({"action": "claim"})
    job = claimed.get("job")
    if not job:
        print("No queued malware scan jobs.")
        return
    job_id, product_id = job["job_id"], job["product_id"]
    try:
        digest, total = hashlib.sha256(), 0
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "upload"
            with requests.get(job["download_url"], stream=True, timeout=(20, 300)) as response:
                response.raise_for_status()
                with target.open("wb") as output:
                    for chunk in response.iter_content(chunk_size=1024 * 1024):
                        if not chunk:
                            continue
                        total += len(chunk)
                        if total > MAX_BYTES:
                            raise ValueError("File exceeds 500 MB limit")
                        digest.update(chunk)
                        output.write(chunk)
            if total < 1:
                raise ValueError("Empty files are not accepted")
            detected = inspect_content(str(target), job["file_name"])
            version = subprocess.run(["clamscan", "--version"], capture_output=True, text=True, check=True).stdout.strip()
            scan = subprocess.run(["clamscan", "--no-summary", str(target)], capture_output=True, text=True, timeout=600)
            if scan.returncode not in (0, 1):
                raise RuntimeError("ClamAV returned an unexpected exit code")
            result = {
                "clean": scan.returncode == 0,
                "sha256": digest.hexdigest(),
                "size_bytes": total,
                "detected_mime": detected,
                "engine": version[:80],
            }
        completed = post({"action": "complete", "job_id": job_id, "product_id": product_id, "result": result})
        print("Scan completed:", completed.get("scan_status"))
    except Exception as exc:
        try:
            post({"action": "complete", "job_id": job_id, "product_id": product_id, "error_message": str(exc)[:500]})
        finally:
            raise

if __name__ == "__main__":
    main()
