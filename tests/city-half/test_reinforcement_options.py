import itertools
import unittest

from sim import Harness, goal, intent, state
from test_native_persistent import corridor_board
from test_preemption import threat_board


def options(allow, persist):
    return {"allowTaskReinforcement": allow, "persistTaskTransport": persist}


def supply_board():
    sim = corridor_board(target_army=40)
    sim.tile(4, 4, owner=0, army=1)
    sim.tile(5, 4, owner=0, army=30)
    return sim


class ReinforcementOptionsTest(unittest.TestCase):
    def test_four_combinations_gate_only_implicit_attack_supply(self):
        for kind, allow, persist in itertools.product(
                ("capture_city", "attack_general"), (False, True), (False, True)):
            with self.subTest(kind=kind, allow=allow, persist=persist):
                sim = supply_board()
                if kind == "attack_general":
                    sim.general[80] = None
                    sim.tile(6, 4, owner=1, army=40, general=1)
                h = Harness(sim, task_execution=options(allow, persist))
                h.prime()
                active = state(intent(goal(kind, (6, 4), player=1)))
                out = h.step(active)
                self.assertEqual(out["diagnostics"]["taskExecution"], options(allow, persist))
                self.assertEqual(out["task"]["mainTile"], sim.idx(5, 4))
                if allow:
                    self.assertEqual(out["diagnostics"]["mode"], "reinforcement_transport", out)
                    self.assertEqual(out["move"], {"from": sim.idx(4, 5),
                                                   "to": sim.idx(4, 4), "half": False})
                else:
                    self.assertIsNone(out["move"], out)
                    self.assertEqual(out["strategyFeedback"]["status"], "blocked")
                    self.assertEqual(sim.army[sim.idx(4, 5)], 20)

    def test_nonpersistent_supply_rechecks_attack_after_confirmed_transport_step(self):
        for persist in (False, True):
            with self.subTest(persist=persist):
                sim = supply_board()
                h = Harness(sim, task_execution=options(True, persist))
                h.prime()
                active = state(intent(goal("capture_city", (6, 4))))
                first = h.step(active)
                self.assertEqual(first["diagnostics"]["mode"], "reinforcement_transport")
                sim.apply_move(0, first["move"])
                # The opponent withdraws most of the target garrison while the donor moves.
                sim.army[sim.idx(6, 4)] = 5
                out = h.step(active)
                self.assertIsNone(out["diagnostics"]["lastRejectedStep"], out)
                self.assertEqual(out["strategyFeedback"]["revision"], 1)
                if persist:
                    self.assertEqual(out["move"], {"from": sim.idx(4, 4),
                                                   "to": sim.idx(5, 4), "half": False})
                    self.assertEqual(out["diagnostics"]["mode"], "reinforcement_transport")
                else:
                    self.assertEqual(out["move"], {"from": sim.idx(5, 4),
                                                   "to": sim.idx(6, 4), "half": False})
                    self.assertIsNone(h.adapter.backend.task["transport"])

    def test_nonpersistent_supply_can_still_deliver_and_finish_same_task(self):
        for persist in (False, True):
            with self.subTest(persist=persist):
                sim = supply_board()
                h = Harness(sim, task_execution=options(True, persist))
                h.prime()
                active = state(intent(goal("capture_city", (6, 4))))
                for _ in range(8):
                    out = h.play(active)
                    if sim.owner[sim.idx(6, 4)] == 0:
                        break
                self.assertEqual(sim.owner[sim.idx(6, 4)], 0, out)
                self.assertEqual(out["strategyFeedback"]["revision"], 1)

    def test_explicit_gather_and_defend_traces_are_unchanged_in_all_combinations(self):
        for kind in ("gather", "defend"):
            reference = None
            for allow, persist in itertools.product((False, True), repeat=2):
                with self.subTest(kind=kind, allow=allow, persist=persist):
                    sim = supply_board()
                    h = Harness(sim, task_execution=options(allow, persist))
                    h.prime()
                    active = state(intent(goal(kind, (5, 4))))
                    trace = [h.play(active)["move"] for _ in range(3)]
                    if reference is None:
                        reference = trace
                    self.assertEqual(trace, reference)
                    self.assertGreater(sim.army[sim.idx(5, 4)], 30)

    def test_disabled_supply_keeps_pickup_on_the_attack_route(self):
        sim = corridor_board(target_army=30)
        sim.tile(4, 4, owner=0, army=25)
        sim.tile(5, 4, owner=0, army=15)
        h = Harness(sim, task_execution=options(False, False))
        h.prime()
        active = state(intent(goal("capture_city", (6, 4))))
        modes = []
        for _ in range(5):
            out = h.play(active)
            modes.append(out["diagnostics"]["mode"])
            if sim.owner[sim.idx(6, 4)] == 0:
                break
        self.assertEqual(sim.owner[sim.idx(6, 4)], 0, out)
        self.assertNotIn("reinforcement_transport", modes)

    def test_all_combinations_keep_emergency_preemption_and_hard_constraints(self):
        for allow, persist in itertools.product((False, True), repeat=2):
            for reserved in (False, True):
                with self.subTest(allow=allow, persist=persist, reserved=reserved):
                    sim = threat_board()
                    h = Harness(sim, task_execution=options(allow, persist))
                    h.prime()
                    constraints = {"reserves": [{"tile": {"x": 0, "y": 7}, "armies": 19}]} if reserved else {}
                    out = h.step(state(intent(goal("gather", (0, 0)), constraints=constraints)))
                    if reserved:
                        self.assertNotEqual(out["strategyFeedback"]["status"], "preempted", out)
                        self.assertIn("preemptionDenied", out["diagnostics"])
                    else:
                        self.assertEqual(out["strategyFeedback"]["status"], "preempted", out)

    def test_missing_options_preserve_default_trace(self):
        traces = []
        for setting in (None, options(True, True)):
            sim = supply_board()
            h = Harness(sim, task_execution=setting)
            h.prime()
            active = state(intent(goal("capture_city", (6, 4))))
            traces.append([(out["move"], out["strategyFeedback"], out["task"])
                           for out in (h.play(active) for _ in range(5))])
        self.assertEqual(traces[0], traces[1])

    def test_adapter_rejects_nonboolean_or_unknown_options(self):
        for setting in (None, [], {"allowTaskReinforcement": "false"},
                        {"persistTaskTransport": 0}, {"unknown": True}):
            with self.subTest(setting=setting):
                from adapter import Adapter
                with self.assertRaises(ValueError):
                    Adapter().init({"taskExecution": setting})


if __name__ == "__main__":
    unittest.main()
