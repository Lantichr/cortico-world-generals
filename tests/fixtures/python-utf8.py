"""Round-trip Unicode through the actual isolated subprocess streams."""
import json
import sys

for line in sys.stdin:
    request = json.loads(line)
    print(json.dumps({"id": request["id"], "payload": request["payload"],
                      "encoding": sys.stdin.encoding, "utf8Mode": sys.flags.utf8_mode},
                     ensure_ascii=False), flush=True)
