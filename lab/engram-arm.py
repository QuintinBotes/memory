"""Reference replay adapter for Engram v3.7.2. Pass its local executable as argv[1]."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def run(binary, directory):
    env = {"PATH": os.environ["PATH"], "HOME": directory, "ENGRAM_DATA_DIR": directory,
           "DO_NOT_TRACK": "1", "ENGRAM_CLOUD_AUTOSYNC": "0"}
    with subprocess.Popen([binary, "mcp", "--project", "replay"], cwd=directory, env=env,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as proc:
        def request(method, params, ident=1):
            message = {"jsonrpc": "2.0", "method": method, "params": params}
            if ident is not None:
                message["id"] = ident
            proc.stdin.write(json.dumps(message) + "\n")
            proc.stdin.flush()
            if ident is not None:
                return json.loads(proc.stdout.readline())["result"]

        def tool(name, **args):
            reply = request("tools/call", {"name": name, "arguments": args})
            if reply.get("isError"):
                raise RuntimeError("Engram refused " + name)
            return json.loads(reply["content"][0]["text"])

        try:
            request("initialize", {"protocolVersion": "2024-11-05", "capabilities": {},
                                   "clientInfo": {"name": "memory-replay", "version": "1"}})
            request("notifications/initialized", {}, None)
            for line in sys.stdin:
                q = json.loads(line)
                if q["op"] == "hello":
                    reply = {"telemetry": "off", "protocol": 2}
                elif q["op"] == "ingest":
                    tool("mem_session_start", id="replay")
                    for record in q["evidence"]:
                        body = " ".join([record["at"], record.get("path", ""), record["statement"]])
                        tool("mem_save", session_id="replay", title=record["statement"], content=body,
                             capture_prompt=False, type=record["kind"])
                    reply = {"ok": True}
                elif "asOf" in q:
                    reply = {"unsupported": True}
                else:
                    query = " ".join(filter(None, [q["question"], q.get("path")]))
                    result = tool("mem_search", query=query, project="replay", limit=5,
                                  match_mode="any", response_format="compact")
                    reply = {"hits": [hit["preview"] for hit in result.get("results", [])]}
                print(json.dumps(reply), flush=True)
        finally:
            proc.stdin.close()
            proc.terminate()


if __name__ == "__main__":
    executable = str(Path(sys.argv[1]).resolve(strict=True))
    with tempfile.TemporaryDirectory(prefix="memory-engram-") as data:
        run(executable, data)
