"""Pure in-memory SPP simulator. No serial or Bluetooth access."""
import json
import sys
import threading
import time
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parent
DEV = {d["id"]: d for d in json.loads((ROOT/"devices.json").read_text("utf8"))["devices"]}
PORTS = [{"port": "SIM-"+k, "profile": k} for k in DEV]
LOCK = threading.Lock()


def require(condition):
    if not condition:
        raise ValueError("状态或参数不允许此操作")


class Simulator:
    def __init__(self):
        self.start = time.monotonic()
        self.profile = self.port = None
        self.stage = self.bad = self.good = self.seq = self.score = 0
        self.light = self.cut = False
        self.lost = 0
        self.sample = self.start
        self.frames = []
        self.fault = ""
        self.last = self.beat = self.changed = self.start

    def stop(self, fault):
        self.stage = 0
        self.light = False
        self.fault = fault

    def tick(self, t):
        if not self.profile:
            return
        # Independent simulated controller feed, never driven by browser polls.
        if t-self.beat >= 1.5:
            self.stop("WEB_TIMEOUT")
            self.profile = self.port = None
            return
        if t-self.last >= .3:
            self.stop("WATCHDOG")
        if self.cut:
            missing = int((t-self.sample)/.05)
            self.lost += missing
            self.sample += missing*.05
            return
        if t-self.last >= .05:
            self.good += 1
            self.last = t
        if self.fault:
            return
        if self.stage in (1,2,3,4,5,7,8) and t-self.changed >= .7:
            self.stage = (self.stage+1) % 9
            self.changed = t

    def state(self, t):
        online = bool(self.profile) and not self.cut
        kind = DEV[self.profile]["panel"] if self.profile else ""
        ok = online and not self.fault
        a = ok and kind == "stages"
        return dict(mock=True, online=online, connected=bool(self.profile),
                    profile=self.profile, port=self.port, stage=self.stage,
                    armed=a and self.stage==6, fault=self.fault,
                    can_load=a and self.stage==0, can_fire=a and self.stage==6,
                    can_send=ok and kind in ("sensor","terminal"),
                    rx_ok=self.good, rx_bad=self.bad, rx_lost=self.lost, uptime=int(t-self.start),
                    heartbeat_ms=int((t-self.beat)*1000) if self.profile else None,
                    frames=self.frames, score=self.score, light=self.light, cut=self.cut)

    def handle(self, path, body, t):
        self.tick(t)
        s = self.state(t)
        if path == "/api/state":
            return s
        if path == "/api/ports":
            return {"ports": PORTS}
        if path == "/api/connect":
            require(not self.profile and body in PORTS)
            self.__init__()
            self.profile, self.port = body["profile"], body["port"]
            self.last = self.beat = t
        elif path == "/api/disconnect":
            self.stop("")
            self.profile = self.port = None
        elif path == "/api/key" and body.get("key") == "estop":
            self.stop("ESTOP")
        elif path == "/api/heartbeat":
            require(self.profile and body.get("profile")==self.profile)
            self.beat = t
        elif path == "/api/mock":
            require(self.profile)
            action = body["action"]
            if action == "cut":
                self.cut = not self.cut
                self.sample = t
            elif action == "bad":
                self.bad += 1
            else:
                raise ValueError()
        elif path == "/api/key":
            require(s["online"])
            key = body["key"]
            if key == "0":
                self.stop("")
            else:
                require((key=="1" and s["can_load"]) or (key=="2" and s["can_fire"]))
                self.stage = 1 if key=="1" else 7
                self.changed = t
        elif path == "/api/send":
            require(s["can_send"] and body["profile"]==self.profile)
            data = bytes.fromhex(body["hex"])
            require(0<len(data)<=512)
            device = DEV[self.profile]
            if device["panel"]=="sensor":
                require(any(data==bytes.fromhex(c["hex"]) for c in device["commands"]))
                if data==b"\x01":
                    self.score += 1
                elif data.startswith(b"\xaa\x02"):
                    self.light = bool(data[2])
                data = f"SCORE={self.score} LED={int(self.light)}".encode()
            self.seq += 1
            self.frames = (self.frames+[dict(id=self.seq, hex=data.hex(" ").upper())])[-50:]
        else:
            raise ValueError()
        return {"ok": True}


sim = Simulator()


class Handler(BaseHTTPRequestHandler):
    def reply(self, status, obj, mime="application/json"):
        raw = obj if isinstance(obj, bytes) else json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", mime+"; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'")
        self.end_headers()
        self.wfile.write(raw)

    def request_api(self):
        host = "127.0.0.1:"+str(self.server.server_port)
        post = self.command=="POST"
        origin = self.headers.get("Origin")
        if (self.headers.get("Host")!=host or
            ((post or origin is not None) and origin!="http://"+host) or
            self.headers.get("Sec-Fetch-Site") not in (None,"same-origin","none")):
            return self.reply(403, {})
        assets = {"/":"text/html","/index.html":"text/html","/app.js":"text/javascript",
                  "/style.css":"text/css","/devices.json":"application/json"}
        if not post and self.path in assets:
            name = "index.html" if self.path=="/" else self.path[1:]
            return self.reply(200, (ROOT/name).read_bytes(), assets[self.path])
        if post == (self.path in ("/api/state","/api/ports")):
            return self.reply(405,{})
        try:
            body = {}
            if post:
                n = int(self.headers.get("Content-Length","0"))
                require(0<n<=8192 and self.headers.get_content_type()=="application/json")
                body = json.loads(self.rfile.read(n))
                require(isinstance(body,dict))
            with LOCK:
                result = sim.handle(self.path, body, time.monotonic())
                raw = json.dumps(result).encode()
        except (ValueError,KeyError,TypeError):
            return self.reply(409, {"error":"状态或参数不允许此操作"})
        self.reply(200, raw)

    do_GET = do_POST = request_api

    def log_message(self, *args):
        pass


def monitor():
    while True:
        time.sleep(.01)
        with LOCK:
            sim.tick(time.monotonic())


if __name__=="__main__":
    server = ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1]) if len(sys.argv)>1 else 8765), Handler)
    threading.Thread(target=monitor, daemon=True).start()
    print(f"http://127.0.0.1:{server.server_port}/", flush=True)
    server.serve_forever()
