"""Run with py -B -m unittest -v. No running server needed."""
import unittest
from mock import Simulator, PORTS


class TestMock(unittest.TestCase):
    def connect(self, profile):
        self.sim = Simulator()
        self.t = self.sim.start
        self.call("connect", **next(p for p in PORTS if p["profile"]==profile))

    def call(self, path, **data):
        return self.sim.handle("/api/"+path, data, self.t)

    def advance(self, steps, heartbeat=True):
        for _ in range(steps):
            self.t += .051
            self.sim.tick(self.t)
            if heartbeat and self.sim.profile:
                self.call("heartbeat", profile=self.sim.profile)
        return self.call("state")

    def test_stages(self):
        self.connect("A")
        with self.assertRaises(ValueError):
            self.call("key",key="2")
        self.call("key",key="1")
        with self.assertRaises(ValueError):
            self.call("key",key="1")
        self.assertTrue(self.advance(72)["can_fire"])
        self.call("key",key="2")
        self.assertEqual(self.call("state")["stage"],7)
        self.assertTrue(self.advance(30)["can_load"])

    def test_stop(self):
        self.connect("A")
        self.call("key",key="1")
        self.call("key",key="estop")
        self.assertFalse(self.advance(80)["can_load"])
        self.call("key",key="0")
        self.assertTrue(self.call("state")["can_load"])

    def test_watchdog(self):
        self.connect("A")
        self.call("key",key="1")
        self.call("mock",action="cut")
        self.assertFalse(self.advance(5)["fault"])
        state=self.advance(1)
        self.assertEqual(state["fault"],"WATCHDOG")
        self.assertGreater(state["rx_lost"],0)
        self.assertEqual(state["stage"],0)

    def test_timeout(self):
        self.connect("A")
        self.call("key",key="1")
        self.assertTrue(self.advance(29,False)["connected"])
        self.assertEqual(self.advance(1,False)["fault"],"WEB_TIMEOUT")

    def test_data(self):
        self.connect("B")
        self.call("send",profile="B",hex="50")
        self.assertEqual(len(self.call("state")["frames"]),1)
        with self.assertRaises(ValueError):
            self.call("send",profile="B",hex="AA 02 01 55")
        with self.assertRaises(ValueError):
            self.call("send",profile="B",hex="FF")
        self.connect("C")
        self.call("send",profile="C",hex="00 41 FF")
        self.assertEqual(self.call("state")["frames"][0]["hex"],"00 41 FF")
        self.call("key",key="estop")
        with self.assertRaises(ValueError):
            self.call("send",profile="C",hex="01")
        self.call("key",key="0")
        self.assertTrue(self.call("state")["can_send"])
