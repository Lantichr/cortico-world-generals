import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
IMPL = os.path.abspath(os.path.join(HERE, "..", "..", "src", "agent", "city-half"))
for path in (IMPL, HERE):
    if path not in sys.path:
        sys.path.insert(0, path)

from backend import Backend, Constraints, Observation  # noqa: E402
from harris_env import build_map, reconcile_generals, server_data, start_data  # noqa: E402
from native_candidate import _exact_step, build_native_candidate  # noqa: E402


def raw(turn=202, width=5, height=3):
    value = dict(width=width, height=height, playerIndex=0, playerCount=2, turn=turn,
                 armies=[0] * (width * height), terrain=[-1] * (width * height), cities=[],
                 generals=[0, 14], scores=[dict(i=0, total=100, tiles=2, dead=False),
                                           dict(i=1, total=10, tiles=1, dead=False)],
                 swamps=[], modifiers=[])
    for index, owner, army in [(0, 0, 100), (6, 0, 100), (14, 1, 10)]:
        value["terrain"][index], value["armies"][index] = owner, army
    return value


class LookoutObservatoryTest(unittest.TestCase):
    def test_raw_category_is_preserved_but_harris_map_treats_both_as_blocked(self):
        for terrain in (-5, -6):
            value = raw()
            value["terrain"][7] = terrain
            obs = Observation(value, 0)
            self.assertTrue(obs.known_wall(7))
            self.assertEqual(obs.terrain[7], terrain)
            start = start_data(0, 2, "lookout")
            game = build_map(start, value)
            game.update(server_data(value))
            self.assertEqual(game.grid[1][2].tile, -2)
            self.assertEqual(Constraints().check(obs, game, {"from": 6, "to": 7, "half": False}),
                             "strategy_target_not_passable")


class LeapfrogTest(unittest.TestCase):
    def test_authoritative_general_pointer_survives_old_general_becoming_city(self):
        before = raw()
        before["generals"][0] = 10
        before["terrain"][10], before["armies"][10] = 0, 50
        game = build_map(start_data(0, 2, "leapfrog", modifiers=[0]), before)
        after = raw(turn=202)
        after["terrain"][10], after["armies"][10] = 0, 50
        after["cities"] = [10]
        after["generals"][0] = 0
        game.update(server_data(after))
        reconcile_generals(game, server_data(after))
        self.assertIsNotNone(game.generals[0])
        self.assertEqual(game.grid[0][0], game.generals[0])
        fogged = raw(turn=203)
        fogged["generals"] = [-1, -1]
        reconcile_generals(game, server_data(fogged))
        self.assertEqual(game.grid[0][0], game.generals[0])


class PendingRuleTest(unittest.TestCase):
    def make_backend(self, value, pending, defection=False):
        backend = object.__new__(Backend)
        backend.obs = Observation(value, 0)
        backend.player_index = 0
        backend.defection = defection
        backend.last_rejected_step = None
        backend.task = {"main": pending["from"], "transport": None, "last_rejected": None, "pending": pending}
        return backend

    def test_swamp_destination_allows_even_tick_drain(self):
        value = raw()
        value["terrain"][0], value["armies"][0] = 0, 2
        value["terrain"][1], value["armies"][1] = 0, 108
        value["swamps"] = [1]
        pending = dict(turn=201, revision=1, source_army=100, sent=99, source_produces=True,
                       source_was_self=True, target_was_self=True, target_army=10,
                       target_owner=0, **{"from": 0, "to": 1, "source_is_general": True,
                                         "source_swamp": False, "target_swamp": True})
        backend = self.make_backend(value, pending)
        backend._verify_pending(2)
        self.assertIsNone(backend.task["last_rejected"])
        self.assertEqual(backend.task["main"], 1)

    def test_swamp_zero_neutralization_is_not_confirmed(self):
        value = raw()
        value["terrain"][0], value["armies"][0] = 0, 1
        value["terrain"][1], value["armies"][1] = -1, 0
        value["swamps"] = [1]
        pending = dict(turn=201, revision=1, source_army=100, sent=99, source_produces=False,
                       source_was_self=True, target_was_self=True, target_army=1,
                       target_owner=0, **{"from": 0, "to": 1, "source_is_general": False,
                                         "source_swamp": False, "target_swamp": True})
        backend = self.make_backend(value, pending)
        backend._verify_pending(2)
        self.assertEqual(backend.task["last_rejected"], "own_destination_army_missing")
        self.assertEqual(backend.task["main"], 0)

    def test_source_swamp_natural_drain_does_not_pay_for_a_move(self):
        value = raw()
        value["terrain"][0], value["armies"][0] = 0, 1
        value["terrain"][1], value["armies"][1] = 0, 1
        value["swamps"] = [0]
        pending = dict(turn=201, revision=1, source_army=2, sent=1, source_produces=False,
                       source_was_self=True, target_was_self=True, target_army=0,
                       target_owner=0, **{"from": 0, "to": 1, "source_is_general": False,
                                         "source_swamp": True, "target_swamp": False})
        backend = self.make_backend(value, pending)
        backend._verify_pending(2)
        self.assertEqual(backend.task["last_rejected"], "own_destination_army_missing")
        self.assertEqual(backend.task["main"], 0)

    def test_source_swamp_general_two_to_one_is_a_valid_paid_move(self):
        value = raw()
        value["terrain"][0], value["armies"][0] = 0, 1
        value["terrain"][1], value["armies"][1] = 0, 1
        value["swamps"] = [0]
        pending = dict(turn=201, revision=1, source_army=2, sent=1, source_produces=True,
                       source_was_self=True, target_was_self=True, target_army=0,
                       target_owner=0, **{"from": 0, "to": 1, "source_is_general": True,
                                         "source_swamp": True, "target_swamp": False})
        backend = self.make_backend(value, pending)
        backend._verify_pending(2)
        self.assertIsNone(backend.task["last_rejected"])
        self.assertEqual(backend.task["main"], 1)

    def test_target_swamp_city_natural_production_is_not_confirmed(self):
        value = raw(turn=202)
        value["terrain"][0], value["armies"][0] = 0, 9
        value["terrain"][1], value["armies"][1] = 0, 0
        value["cities"] = [1]
        value["swamps"] = [1]
        pending = dict(turn=201, revision=1, source_army=10, sent=1, source_produces=False,
                       source_was_self=True, target_was_self=True, target_army=0,
                       target_owner=0, target_produces=True,
                       **{"from": 0, "to": 1, "source_is_general": False,
                          "source_swamp": False, "target_swamp": True})
        backend = self.make_backend(value, pending)
        backend._verify_pending(2)
        self.assertEqual(backend.task["last_rejected"], "own_destination_army_missing")
        self.assertEqual(backend.task["main"], 0)

    def test_gap_source_disappears_without_target_change_is_not_confirmed(self):
        value = raw(turn=204)
        value["terrain"][0], value["armies"][0] = -1, 0
        value["terrain"][1], value["armies"][1] = 0, 10
        value["swamps"] = [0, 1]
        value["cities"] = [1]
        pending = dict(turn=201, revision=1, source_army=2, sent=1, source_produces=False,
                       source_was_self=True, target_was_self=True, target_army=10,
                       target_owner=0, target_produces=True,
                       **{"from": 0, "to": 1, "source_is_general": False,
                          "source_swamp": True, "target_swamp": True})
        backend = self.make_backend(value, pending)
        backend._verify_pending(2)
        self.assertEqual(backend.task["last_rejected"], "own_destination_army_missing")
        self.assertEqual(backend.task["main"], 0)

    def test_source_swamp_with_target_city_natural_growth(self):
        for target_army, expected_main in ((12, 6), (13, 7)):
            value = raw(turn=204)
            value["terrain"][6], value["armies"][6] = -1, 0
            value["terrain"][7], value["armies"][7] = 0, target_army
            value["swamps"] = [6]
            value["cities"] = [7]
            pending = dict(turn=201, revision=1, source_army=2, sent=1, source_produces=False,
                           source_was_self=True, target_was_self=True, target_army=10,
                           target_owner=0, target_produces=True,
                           **{"from": 6, "to": 7, "source_is_general": False,
                              "source_swamp": True, "target_swamp": False})
            backend = self.make_backend(value, pending)
            backend._verify_pending(2)
            self.assertEqual(backend.task["main"], expected_main)

    def test_source_swamp_with_target_land_natural_growth(self):
        for target_army, expected_main in ((11, 6), (12, 7)):
            value = raw(turn=254)
            value["terrain"][6], value["armies"][6] = -1, 0
            value["terrain"][7], value["armies"][7] = 0, target_army
            value["swamps"] = [6]
            pending = dict(turn=249, revision=1, source_army=2, sent=1, source_produces=False,
                           source_was_self=True, target_was_self=True, target_army=10,
                           target_owner=0, target_produces=False,
                           **{"from": 6, "to": 7, "source_is_general": False,
                              "source_swamp": True, "target_swamp": False})
            backend = self.make_backend(value, pending)
            backend._verify_pending(2)
            self.assertEqual(backend.task["main"], expected_main)

    def test_desert_source_omits_land_growth(self):
        value = raw(turn=250)
        value["terrain"][6], value["armies"][6] = 0, 1
        value["terrain"][7], value["armies"][7] = 0, 11
        value["deserts"] = [6]
        pending = dict(turn=249, revision=1, source_army=2, sent=1, source_produces=False,
                       source_was_self=True, target_was_self=True, target_army=10,
                       target_owner=0, target_produces=False,
                       **{"from": 6, "to": 7, "source_is_general": False,
                          "source_swamp": False, "target_swamp": False,
                          "source_desert": True, "target_desert": False})
        backend = self.make_backend(value, pending)
        backend._verify_pending(2)
        self.assertEqual(backend.task["last_rejected"], "own_destination_army_missing")

    def test_desert_target_omits_land_growth(self):
        value = raw(turn=250)
        value["terrain"][6], value["armies"][6] = 0, 2
        value["terrain"][7], value["armies"][7] = 0, 10
        value["deserts"] = [7]
        pending = dict(turn=249, revision=1, source_army=2, sent=1, source_produces=False,
                       source_was_self=True, target_was_self=True, target_army=10,
                       target_owner=0, target_produces=False,
                       **{"from": 6, "to": 7, "source_is_general": False,
                          "source_swamp": False, "target_swamp": False,
                          "source_desert": False, "target_desert": True})
        backend = self.make_backend(value, pending)
        backend._verify_pending(2)
        self.assertEqual(backend.task["last_rejected"], "own_destination_army_missing")

    def test_desert_city_keeps_production_without_land_growth(self):
        value = raw(turn=250)
        value["terrain"][6], value["armies"][6] = 0, 1
        value["terrain"][7], value["armies"][7] = 0, 11
        value["cities"] = [7]
        value["deserts"] = [6, 7]
        pending = dict(turn=249, revision=1, source_army=2, sent=1, source_produces=False,
                       source_was_self=True, target_was_self=True, target_army=10,
                       target_owner=0, target_produces=True,
                       **{"from": 6, "to": 7, "source_is_general": False,
                          "source_swamp": False, "target_swamp": False,
                          "source_desert": True, "target_desert": True})
        backend = self.make_backend(value, pending)
        backend._verify_pending(2)
        self.assertEqual(backend.task["last_rejected"], "own_destination_army_missing")

    def test_desert_low_army_no_move_does_not_get_land_growth(self):
        for half in (False, True):
            value = raw(turn=250)
            value["terrain"][6], value["armies"][6] = 0, 2
            value["terrain"][7], value["armies"][7] = 0, 11
            value["deserts"] = [6]
            pending = dict(turn=249, revision=1, source_army=2, sent=1, source_produces=False,
                           source_was_self=True, target_was_self=True, target_army=10,
                           target_owner=0, target_produces=False,
                           **{"from": 6, "to": 7, "half": half, "source_is_general": False,
                              "source_swamp": False, "target_swamp": False,
                              "source_desert": True, "target_desert": False})
            backend = self.make_backend(value, pending)
            backend._verify_pending(2)
            self.assertEqual(backend.task["last_rejected"], "own_destination_army_missing")

    def test_desert_low_army_executed_full_and_half(self):
        for half in (False, True):
            value = raw(turn=250)
            value["terrain"][6], value["armies"][6] = 0, 1
            value["terrain"][7], value["armies"][7] = 0, 12
            value["deserts"] = [6]
            pending = dict(turn=249, revision=1, source_army=2, sent=1, source_produces=False,
                           source_was_self=True, target_was_self=True, target_army=10,
                           target_owner=0, target_produces=False,
                           **{"from": 6, "to": 7, "half": half, "source_is_general": False,
                              "source_swamp": False, "target_swamp": False,
                              "source_desert": True, "target_desert": False})
            backend = self.make_backend(value, pending)
            backend._verify_pending(2)
            self.assertIsNone(backend.task["last_rejected"])
            self.assertEqual(backend.task["main"], 7)

    def test_desert_and_swamp_endpoint_combination(self):
        value = raw(turn=250)
        value["terrain"][6], value["armies"][6] = 0, 1
        value["terrain"][7], value["armies"][7] = 0, 10
        value["swamps"] = [7]
        value["deserts"] = [6]
        pending = dict(turn=249, revision=1, source_army=2, sent=1, source_produces=False,
                       source_was_self=True, target_was_self=True, target_army=10,
                       target_owner=0, target_produces=False,
                       **{"from": 6, "to": 7, "source_is_general": False,
                          "source_swamp": False, "target_swamp": True,
                          "source_desert": True, "target_desert": False})
        backend = self.make_backend(value, pending)
        backend._verify_pending(2)
        self.assertEqual(backend.task["last_rejected"], "own_destination_army_missing")

    def test_desert_full_and_half_moves(self):
        for sent, source_after, target_after in ((99, 1, 110), (50, 50, 61)):
            value = raw(turn=250)
            value["terrain"][6], value["armies"][6] = 0, source_after
            value["terrain"][7], value["armies"][7] = 0, target_after
            value["deserts"] = [6]
            pending = dict(turn=249, revision=1, source_army=100, sent=sent,
                           source_produces=False, source_was_self=True, target_was_self=True,
                           target_army=10, target_owner=0, target_produces=False,
                           **{"from": 6, "to": 7, "source_is_general": False,
                              "source_swamp": False, "target_swamp": False,
                              "source_desert": True, "target_desert": False})
            backend = self.make_backend(value, pending)
            backend._verify_pending(2)
            self.assertIsNone(backend.task["last_rejected"])
            self.assertEqual(backend.task["main"], 7)

    def test_target_swamp_natural_drain_is_not_a_weakening_attack(self):
        value = raw()
        value["terrain"][0], value["armies"][0] = 0, 1
        value["terrain"][1], value["armies"][1] = 1, 4
        value["swamps"] = [1]
        pending = dict(turn=201, revision=1, source_army=10, sent=9, source_produces=False,
                       source_was_self=True, target_was_self=False, target_army=5,
                       target_owner=1, **{"from": 0, "to": 1, "source_is_general": False,
                                         "source_swamp": False, "target_swamp": True})
        backend = self.make_backend(value, pending)
        backend._verify_pending(2)
        self.assertEqual(backend.task["last_rejected"], "destination_not_owned")
        self.assertEqual(backend.task["main"], 0)

    def test_swamp_city_production_and_drain_are_not_a_weakening_attack(self):
        value = raw(turn=202)
        value["terrain"][0], value["armies"][0] = 0, 1
        value["terrain"][1], value["armies"][1] = 1, 5
        value["cities"] = [1]
        value["swamps"] = [1]
        pending = dict(turn=201, revision=1, source_army=10, sent=9, source_produces=False,
                       source_was_self=True, target_was_self=False, target_army=5,
                       target_owner=1, **{"from": 0, "to": 1, "source_is_general": False,
                                         "source_swamp": False, "target_swamp": True})
        backend = self.make_backend(value, pending)
        backend._verify_pending(2)
        self.assertEqual(backend.task["last_rejected"], "destination_not_owned")

    def test_defection_full_refund_without_target_change_is_not_confirmation(self):
        value = raw()
        value["terrain"][0], value["armies"][0] = 0, 100
        value["terrain"][1], value["armies"][1] = 0, 10
        pending = dict(turn=201, revision=1, source_army=100, sent=99, source_produces=False,
                       source_was_self=True, target_was_self=False, target_army=10,
                       target_owner=1, **{"from": 0, "to": 1, "source_is_general": True,
                                         "source_swamp": False, "target_swamp": False})
        backend = self.make_backend(value, pending, defection=True)
        backend._verify_pending(2)
        self.assertEqual(backend.task["last_rejected"], "destination_not_owned")
        self.assertEqual(backend.task["main"], 0)

    def test_defection_credit_allows_real_departing_general_attack(self):
        value = raw()
        value["terrain"][0], value["armies"][0] = 0, 12   # production + defection credit
        value["terrain"][1], value["armies"][1] = 0, 89
        value["modifiers"] = [9]
        pending = dict(turn=201, revision=1, source_army=100, sent=99, source_produces=True,
                       source_was_self=True, target_was_self=False, target_army=10,
                       target_owner=1, **{"from": 0, "to": 1, "source_is_general": True,
                                         "source_swamp": False, "target_swamp": False})
        backend = self.make_backend(value, pending, defection=True)
        backend._verify_pending(2)
        self.assertIsNone(backend.task["last_rejected"])

    def test_ordinary_attack_without_defection_still_rejects_unpaid_source(self):
        value = raw()
        value["terrain"][0], value["armies"][0] = 0, 12
        value["terrain"][1], value["armies"][1] = 0, 89
        pending = dict(turn=201, revision=1, source_army=100, sent=99, source_produces=True,
                       source_was_self=True, target_was_self=False, target_army=10,
                       target_owner=1, **{"from": 0, "to": 1, "source_is_general": True,
                                         "source_swamp": False, "target_swamp": False})
        backend = self.make_backend(value, pending, defection=False)
        backend._verify_pending(2)
        self.assertEqual(backend.task["last_rejected"], "destination_not_owned")


class OrdinaryEquivalenceTest(unittest.TestCase):
    def test_general_seen_then_fog_waits_while_reference_would_move(self):
        from adapter import Adapter as S2Adapter
        from reference_adapter import Adapter as ReferenceAdapter

        def observation(turn, enemy_visible):
            value = raw(turn=turn)
            value["terrain"][0], value["armies"][0] = 0, 12
            value["terrain"][1], value["armies"][1] = 0, 5
            value["terrain"][6], value["armies"][6] = (1, 10) if enemy_visible else (-3, 0)
            value["generals"] = [0, 6 if enemy_visible else -1]
            return value

        def move(result):
            if not isinstance(result, dict):
                return None
            return result.get("move", result)

        for mode in ("standard", "city-state"):
            ours = S2Adapter()
            ours.init({"gameId": "ordinary", "playerIndex": 0, "playerCount": 2, "width": 5,
                       "height": 3, "mode": mode, "seed": 4})
            reference = ReferenceAdapter()
            reference.init({"gameId": "ordinary", "playerIndex": 0, "playerCount": 2, "width": 5,
                            "height": 3, "mode": mode, "seed": 4})
            first = (move(ours.step({"observation": observation(201, True)})),
                     move(reference.step({"observation": observation(201, True)})))
            second = (move(ours.step({"observation": observation(202, False)})),
                      move(reference.step({"observation": observation(202, False)})))
            self.assertEqual(first[0], first[1], mode)
            self.assertIsNone(second[0], mode)
            self.assertIsNotNone(second[1], mode)


class NativeSwampStepTest(unittest.TestCase):
    def test_native_step_uses_the_actual_path_offset_for_swamp_drain(self):
        value = raw(turn=201)
        value["terrain"][0], value["armies"][0] = 0, 10
        value["terrain"][1], value["armies"][1] = 0, 0
        value["swamps"] = [1]
        obs = Observation(value, 0)
        first = _exact_step(obs, Constraints(), 0, 1, 10, False, True, turn_offset=1)
        second = _exact_step(obs, Constraints(), 0, 1, 10, False, True, turn_offset=2)
        self.assertEqual(first[2], 8)
        self.assertEqual(second[2], 9)


class BoundedSwampTest(unittest.TestCase):
    def test_two_step_owned_swamp_target_deducts_wait_before_pickup(self):
        value = raw(turn=201)
        for index in (0, 1, 2):
            value["terrain"][index] = 0
        value["armies"][0], value["armies"][1], value["armies"][2] = 100, 0, 10
        value["swamps"] = [2]
        obs = Observation(value, 0)
        game = build_map(start_data(0, 2, "bounded-swamp"), value)
        game.update(server_data(value))
        backend = object.__new__(Backend)
        backend.obs = obs
        backend.width = 5
        backend._plan_budget_remaining = 1000
        backend._plan_nodes_spent = 0
        backend._plan_calls = 0
        backend._plan_cache = {}
        plan = backend._plan_path(game, 0, 2, Constraints(), "normal")
        self.assertTrue(plan["feasible"], plan)
        self.assertEqual(plan["path"], [0, 1, 2])
        self.assertEqual(plan["army"], 107)

    def test_two_step_native_pickup_uses_waiting_swamp_loss(self):
        value = raw(turn=201)
        for index in (0, 1, 2):
            value["terrain"][index] = 0
        value["armies"][0], value["armies"][1], value["armies"][2] = 100, 0, 10
        value["swamps"] = [2]
        obs = Observation(value, 0)
        game = build_map(start_data(0, 2, "native-swamp"), value)
        game.update(server_data(value))
        result = build_native_candidate(obs, game, "gather", 2, Constraints(), "normal",
                                        path_override=[0, 1, 2])
        self.assertTrue(result["full_feasible"], result)
        self.assertEqual(result["full_army"], 107)
        self.assertEqual(result["accounting"][-1]["after"], 107)

    def test_waiting_loss_caps_old_garrison_before_incoming_pickup(self):
        value = raw(turn=201)
        for index in range(5):
            value["terrain"][index] = 0
        value["armies"][0] = 10
        for index in range(1, 5):
            value["armies"][index] = 1 if index == 4 else 0
        value["swamps"] = [4]
        obs = Observation(value, 0)
        game = build_map(start_data(0, 2, "bounded-wait"), value)
        game.update(server_data(value))
        backend = object.__new__(Backend)
        backend.obs = obs
        backend.width = 5
        backend._plan_budget_remaining = 1000
        backend._plan_nodes_spent = 0
        backend._plan_calls = 0
        backend._plan_cache = {}
        plan = backend._plan_path(game, 0, 4, Constraints(), "normal")
        self.assertTrue(plan["feasible"], plan)
        self.assertEqual(plan["path"], [0, 1, 2, 3, 4])
        self.assertEqual(plan["army"], 6)

    def test_owned_swamp_target_at_zero_is_not_feasible(self):
        value = raw(turn=202)
        for index in (0, 1, 2):
            value["terrain"][index] = 0
        value["armies"][0], value["armies"][1], value["armies"][2] = 2, 0, 0
        value["swamps"] = [2]
        obs = Observation(value, 0)
        game = build_map(start_data(0, 2, "bounded-zero"), value)
        game.update(server_data(value))
        backend = object.__new__(Backend)
        backend.obs = obs
        backend.width = 5
        backend._plan_budget_remaining = 1000
        backend._plan_nodes_spent = 0
        backend._plan_calls = 0
        backend._plan_cache = {}
        plan = backend._plan_path(game, 0, 2, Constraints(), "normal")
        self.assertFalse(plan["feasible"], plan)

    def test_native_owned_swamp_target_at_zero_is_not_feasible(self):
        value = raw(turn=202)
        for index in (0, 1, 2):
            value["terrain"][index] = 0
        value["armies"][0], value["armies"][1], value["armies"][2] = 2, 0, 0
        value["swamps"] = [2]
        obs = Observation(value, 0)
        game = build_map(start_data(0, 2, "native-zero"), value)
        game.update(server_data(value))
        result = build_native_candidate(obs, game, "gather", 2, Constraints(), "normal",
                                        path_override=[0, 1, 2])
        self.assertFalse(result["full_feasible"], result)
        self.assertIsNone(result["full_army"], result)


if __name__ == "__main__":
    unittest.main()
